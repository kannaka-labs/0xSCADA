/**
 * Swarm connection options: credentials come from NATS_USER / NATS_PASSWORD,
 * never from the URL, and never reach a log line.
 */

import { describe, expect, it } from "vitest";
import { natsConnectOptions, redactNatsUrl } from "../services/nats/options";

describe("natsConnectOptions", () => {
  it("names no server by default, so the bus stays off (#738)", () => {
    const o = natsConnectOptions({});
    expect(o.servers).toBe("");
    expect(natsConnectOptions({ NATS_URL: "   " }).servers).toBe("");
    expect(o.user).toBeUndefined();
    expect(o.pass).toBeUndefined();
    expect(o.name).toBe("0xscada");
  });

  it("passes NATS_USER and NATS_PASSWORD as user/pass", () => {
    const o = natsConnectOptions({ NATS_URL: "nats://bus:4222", NATS_USER: "scada_sim", NATS_PASSWORD: "s3cret" });
    expect(o).toMatchObject({ servers: "nats://bus:4222", user: "scada_sim", pass: "s3cret" });
  });

  it("ignores a user without a password, and a password without a user", () => {
    expect(natsConnectOptions({ NATS_USER: "scada_sim" }).user).toBeUndefined();
    expect(natsConnectOptions({ NATS_PASSWORD: "x" }).pass).toBeUndefined();
  });
});

describe("redactNatsUrl", () => {
  it("removes userinfo from a URL before it is logged", () => {
    expect(redactNatsUrl("nats://u:p@bus.example:4222")).toBe("nats://bus.example:4222");
    expect(redactNatsUrl("nats://bus.example:4222")).toBe("nats://bus.example:4222");
  });

  it("removes userinfo from a URL without a scheme", () => {
    expect(redactNatsUrl("user:pass@bus.example:4222")).toBe("bus.example:4222");
  });

  it("redacts every entry of a comma-separated server list", () => {
    expect(redactNatsUrl("nats://u:p@a:4222,nats://v:q@b:4222")).toBe(
      "nats://a:4222, nats://b:4222"
    );
  });

  it("removes everything up to the last @ of the authority", () => {
    expect(redactNatsUrl("nats://u:p@ss@bus.example:4222")).toBe("nats://bus.example:4222");
  });

  it("keeps an @ that is not part of the authority", () => {
    const url = "nats://bus.example:4222/events/@v1";
    expect(redactNatsUrl(url)).toBe(url);
  });

  it("leaves a credential-less URL unchanged", () => {
    expect(redactNatsUrl("nats://bus.example:4222")).toBe("nats://bus.example:4222");
  });
});
