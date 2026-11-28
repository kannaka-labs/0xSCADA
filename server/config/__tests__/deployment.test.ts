import { describe, expect, it } from "vitest";

import {
  OPTIONAL_PLANT_SUBSYSTEMS,
  basePath,
  framePolicy,
  isPlantProfile,
  normalizeBasePath,
  plantPublicRead,
  runtimeProfile,
  startsSubsystem,
  trustProxySetting,
  withBasePath,
} from "../deployment";

describe("runtime profile", () => {
  it("defaults to the full profile", () => {
    expect(runtimeProfile({})).toBe("full");
    expect(runtimeProfile({ SCADA_PROFILE: "" })).toBe("full");
    expect(runtimeProfile({ SCADA_PROFILE: "full" })).toBe("full");
    expect(isPlantProfile({})).toBe(false);
  });

  it("selects the plant profile case-insensitively", () => {
    expect(runtimeProfile({ SCADA_PROFILE: "plant" })).toBe("plant");
    expect(runtimeProfile({ SCADA_PROFILE: " Plant " })).toBe("plant");
  });

  it("refuses an unknown profile instead of falling back", () => {
    expect(() => runtimeProfile({ SCADA_PROFILE: "lean" })).toThrow(/SCADA_PROFILE/);
  });

  it("starts every optional subsystem in the full profile", () => {
    for (const name of OPTIONAL_PLANT_SUBSYSTEMS) {
      expect(startsSubsystem(name, {})).toBe(true);
      // PLANT_ENABLE has no meaning outside the plant profile.
      expect(startsSubsystem(name, { PLANT_ENABLE: "" })).toBe(true);
    }
  });

  it("starts no optional subsystem in the plant profile by default", () => {
    for (const name of OPTIONAL_PLANT_SUBSYSTEMS) {
      expect(startsSubsystem(name, { SCADA_PROFILE: "plant" })).toBe(false);
    }
  });

  it("starts exactly the subsystems PLANT_ENABLE names", () => {
    const env = { SCADA_PROFILE: "plant", PLANT_ENABLE: "simulator, NATS" };
    expect(startsSubsystem("simulator", env)).toBe(true);
    expect(startsSubsystem("nats", env)).toBe(true);
    expect(startsSubsystem("agents", env)).toBe(false);
    expect(startsSubsystem("federation", env)).toBe(false);
  });

  it("refuses an unknown subsystem name", () => {
    expect(() =>
      startsSubsystem("nats", { SCADA_PROFILE: "plant", PLANT_ENABLE: "nats,redis" }),
    ).toThrow(/unknown subsystem "redis"/);
  });
});

describe("PLANT_PUBLIC_READ", () => {
  it("is off unless set to true in the plant profile", () => {
    expect(plantPublicRead({})).toBe(false);
    expect(plantPublicRead({ SCADA_PROFILE: "plant" })).toBe(false);
    expect(plantPublicRead({ SCADA_PROFILE: "plant", PLANT_PUBLIC_READ: "false" })).toBe(false);
    expect(plantPublicRead({ SCADA_PROFILE: "plant", PLANT_PUBLIC_READ: "true" })).toBe(true);
  });

  it("does not open the full profile", () => {
    expect(plantPublicRead({ PLANT_PUBLIC_READ: "true" })).toBe(false);
    expect(plantPublicRead({ SCADA_PROFILE: "full", PLANT_PUBLIC_READ: "true" })).toBe(false);
  });

  it("refuses a value that is not a boolean", () => {
    expect(() => plantPublicRead({ SCADA_PROFILE: "plant", PLANT_PUBLIC_READ: "yes" })).toThrow(
      /PLANT_PUBLIC_READ/,
    );
  });
});

describe("base path", () => {
  it("defaults to the root", () => {
    expect(basePath({})).toBe("/");
    expect(normalizeBasePath(undefined)).toBe("/");
    expect(normalizeBasePath("")).toBe("/");
    expect(normalizeBasePath("/")).toBe("/");
  });

  it("normalises slashes", () => {
    expect(normalizeBasePath("/scada")).toBe("/scada");
    expect(normalizeBasePath("scada")).toBe("/scada");
    expect(normalizeBasePath("/scada/")).toBe("/scada");
    expect(normalizeBasePath("//apps/scada//")).toBe("/apps/scada");
    expect(basePath({ BASE_PATH: "/scada/" })).toBe("/scada");
  });

  it("refuses segments that could escape or confuse the prefix", () => {
    for (const bad of ["/..", "/a/../b", "/sca da", "/scada?x", "/%2e%2e", "/a//b", "C:/Program Files/Git/scada"]) {
      expect(() => normalizeBasePath(bad), bad).toThrow(/BASE_PATH/);
    }
  });

  it("joins a prefix and an application path", () => {
    expect(withBasePath("/", "/ws/tags")).toBe("/ws/tags");
    expect(withBasePath("/scada", "/ws/tags")).toBe("/scada/ws/tags");
  });
});

describe("FRAME_ANCESTORS", () => {
  it("denies framing when unset", () => {
    expect(framePolicy({})).toEqual({ xFrameOptions: "DENY", frameAncestors: null });
    expect(framePolicy({ FRAME_ANCESTORS: "  " })).toEqual({
      xFrameOptions: "DENY",
      frameAncestors: null,
    });
  });

  it("allows same-origin framing for self", () => {
    expect(framePolicy({ FRAME_ANCESTORS: "self" })).toEqual({
      xFrameOptions: "SAMEORIGIN",
      frameAncestors: "'self'",
    });
    expect(framePolicy({ FRAME_ANCESTORS: "'self'" }).xFrameOptions).toBe("SAMEORIGIN");
  });

  it("expresses an origin list through frame-ancestors alone", () => {
    expect(
      framePolicy({ FRAME_ANCESTORS: "https://game.example.com, https://Other.example.com:8443" }),
    ).toEqual({
      xFrameOptions: null,
      frameAncestors: "https://game.example.com https://other.example.com:8443",
    });
    expect(framePolicy({ FRAME_ANCESTORS: "self https://game.example.com" })).toEqual({
      xFrameOptions: null,
      frameAncestors: "'self' https://game.example.com",
    });
  });

  it("supports an explicit none", () => {
    expect(framePolicy({ FRAME_ANCESTORS: "none" })).toEqual({
      xFrameOptions: "DENY",
      frameAncestors: "'none'",
    });
  });

  it("refuses anything that is not self or an origin", () => {
    for (const bad of ["*", "game.example.com", "https://a.example/path", "https://a.example; script-src *", "javascript:alert(1)"]) {
      expect(() => framePolicy({ FRAME_ANCESTORS: bad }), bad).toThrow(/FRAME_ANCESTORS/);
    }
  });
});

describe("TRUST_PROXY", () => {
  it("is off unless configured", () => {
    expect(trustProxySetting({})).toBeUndefined();
    expect(trustProxySetting({ TRUST_PROXY: "false" })).toBeUndefined();
  });

  it("passes Express's accepted forms through", () => {
    expect(trustProxySetting({ TRUST_PROXY: "true" })).toBe(true);
    expect(trustProxySetting({ TRUST_PROXY: "1" })).toBe(1);
    expect(trustProxySetting({ TRUST_PROXY: "loopback" })).toBe("loopback");
    expect(trustProxySetting({ TRUST_PROXY: "10.0.0.0/8, loopback" })).toBe("10.0.0.0/8, loopback");
  });
});
