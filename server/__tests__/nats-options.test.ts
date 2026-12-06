/**
 * Swarm connection options: credentials come from NATS_USER / NATS_PASSWORD,
 * never from the URL, and never reach a log line.
 */

import { describe, expect, it } from "vitest";
import { DEFAULT_NATS_URL, natsConnectOptions, redactNatsUrl } from "../services/nats/options";

describe("natsConnectOptions", () => {
  it("defaults to the swarm, anonymously", () => {
    const o = natsConnectOptions({});
    expect(o.servers).toBe(DEFAULT_NATS_URL);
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
});
