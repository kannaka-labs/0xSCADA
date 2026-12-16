/**
 * Tag ingest and read routes behind the real API gateway: authentication,
 * the `tags.ingest` scope, request validation, the per-key rate limit, the
 * history bounds, and the anonymous-read flag.
 */

import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { setupApiGateway, type ApiKeyRecord } from "../../middleware/api-gateway";
import { TagStore } from "../../services/tag-store";
import type { TagUpdate } from "../../websocket/tag-stream";
import { MAX_TAGS_PER_REQUEST, createTagRoutes } from "../tags";

const INGEST_KEY = "ingest-key";
const WRITE_KEY = "write-key";
const READ_KEY = "read-key";
const ADMIN_KEY = "admin-key";

const records: ApiKeyRecord[] = [
  { key: INGEST_KEY, name: "plant", scopes: ["tags.ingest"], createdAt: new Date() },
  { key: WRITE_KEY, name: "writer", scopes: ["write"], createdAt: new Date() },
  { key: READ_KEY, name: "reader", scopes: ["read"], createdAt: new Date() },
  { key: ADMIN_KEY, name: "admin", scopes: ["admin"], createdAt: new Date() },
  {
    key: "expired-key",
    name: "expired",
    scopes: ["tags.ingest"],
    createdAt: new Date(0),
    expiresAt: new Date(1),
  },
];

interface Harness {
  url: string;
  store: TagStore;
  published: TagUpdate[][];
}

let server: Server | undefined;

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

async function start(
  options: { publicRead?: boolean; ingestRequestsPerMinute?: number; publishFails?: boolean } = {},
): Promise<Harness> {
  const store = new TagStore({ historyCapacity: 60 });
  const published: TagUpdate[][] = [];
  const app = express();
  app.use(express.json({ limit: "512kb" }));
  setupApiGateway(app, {
    enableApiKeyAuth: true,
    apiKeys: new Map(records.map((record) => [record.key, record])),
    rateLimit: { windowMs: 60_000, maxRequests: 10_000 },
    publicReadRoutes: options.publicRead ? ["/api/v2/tags"] : [],
  });
  app.use(
    "/api/v2/tags",
    createTagRoutes({
      store,
      publish: (updates) => {
        if (options.publishFails) throw new Error("fan-out down");
        published.push(updates);
      },
      ingestRequestsPerMinute: options.ingestRequestsPerMinute ?? 1000,
    }),
  );
  server = createServer(app);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const port = (server!.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, store, published };
}

const NOW = () => new Date().toISOString();

function tag(name: string, value: unknown = 1, extra: Record<string, unknown> = {}) {
  return { name, value, timestamp: NOW(), ...extra };
}

async function ingest(
  harness: Harness,
  body: unknown,
  key: string | null = INGEST_KEY,
): Promise<{ status: number; body: any }> {
  const response = await fetch(`${harness.url}/api/v2/tags/ingest`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { "x-api-key": key } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function get(
  harness: Harness,
  path: string,
  key: string | null = READ_KEY,
): Promise<{ status: number; body: any }> {
  const response = await fetch(`${harness.url}${path}`, {
    headers: key ? { "x-api-key": key } : {},
  });
  return { status: response.status, body: await response.json() };
}

describe("POST /api/v2/tags/ingest authentication and scope", () => {
  const body = { source: "plant7", tags: [tag("FT-3250", 63.2)] };

  it("refuses a request with no key", async () => {
    const harness = await start();
    expect((await ingest(harness, body, null)).status).toBe(401);
    expect(harness.store.size()).toBe(0);
  });

  it("refuses an unknown or expired key", async () => {
    const harness = await start();
    expect((await ingest(harness, body, "not-a-key")).status).toBe(401);
    expect((await ingest(harness, body, "expired-key")).status).toBe(401);
    expect(harness.store.size()).toBe(0);
  });

  it("refuses a key without the tags.ingest scope, including a generic write key", async () => {
    const harness = await start();
    for (const key of [WRITE_KEY, READ_KEY]) {
      const reply = await ingest(harness, body, key);
      expect(reply.status, key).toBe(403);
    }
    expect(harness.store.size()).toBe(0);
    expect(harness.published).toEqual([]);
  });

  it("accepts the tags.ingest scope and an admin key", async () => {
    const harness = await start();
    expect((await ingest(harness, body, INGEST_KEY)).status).toBe(200);
    expect((await ingest(harness, body, ADMIN_KEY)).status).toBe(200);
  });

  it("still needs the key when anonymous read is on", async () => {
    const harness = await start({ publicRead: true });
    expect((await ingest(harness, body, null)).status).toBe(401);
    expect((await ingest(harness, body, READ_KEY)).status).toBe(403);
    expect((await ingest(harness, body, INGEST_KEY)).status).toBe(200);
  });
});

describe("POST /api/v2/tags/ingest validation", () => {
  it("stores the values, keeps metadata, and publishes one batch", async () => {
    const harness = await start();
    const timestamp = NOW();
    const reply = await ingest(harness, {
      source: "plant7",
      tags: [
        { name: "FT-3250", value: 63.2, unit: "gpm", description: "RBD Oil to Storage Flow", timestamp },
        { name: "M-1101", value: true, quality: "uncertain", timestamp },
        { name: "MODE-2000", value: "AUTO", processArea: "Extraction", timestamp },
      ],
    });

    expect(reply).toEqual({ status: 200, body: { accepted: 3, rejected: [], tags: 3 } });
    expect(harness.store.get("FT-3250")).toMatchObject({
      value: 63.2,
      unit: "gpm",
      description: "RBD Oil to Storage Flow",
      quality: "good",
      source: "plant7",
    });
    expect(harness.published).toEqual([
      [
        { tagName: "FT-3250", value: 63.2, quality: "good", timestamp },
        { tagName: "M-1101", value: true, quality: "uncertain", timestamp },
        { tagName: "MODE-2000", value: "AUTO", quality: "good", timestamp },
      ],
    ]);
  });

  it("accepts 1 and 500 tags and refuses 0 and 501", async () => {
    const harness = await start();
    const many = (count: number) => ({
      source: "plant7",
      tags: Array.from({ length: count }, (_, index) => tag(`T-${index}`, index)),
    });

    expect((await ingest(harness, many(0))).status).toBe(400);
    expect((await ingest(harness, many(1))).status).toBe(200);
    const full = await ingest(harness, many(MAX_TAGS_PER_REQUEST));
    expect(full.status).toBe(200);
    expect(full.body.accepted).toBe(500);
    expect((await ingest(harness, many(MAX_TAGS_PER_REQUEST + 1))).status).toBe(400);
  });

  it.each([
    ["a missing source", { tags: [tag("A-1")] }],
    ["an empty source", { source: "", tags: [tag("A-1")] }],
    ["a source with spaces", { source: "plant 7", tags: [tag("A-1")] }],
    ["tags that are not an array", { source: "s", tags: { name: "A-1" } }],
    ["an unknown top-level field", { source: "s", tags: [tag("A-1")], extra: true }],
    ["a tag name with a space", { source: "s", tags: [tag("FT 3250")] }],
    ["a tag name with a slash", { source: "s", tags: [tag("area/FT-3250")] }],
    ["a tag name with markup", { source: "s", tags: [tag("<img>")] }],
    ["an empty tag name", { source: "s", tags: [tag("")] }],
    ["a tag name over 128 characters", { source: "s", tags: [tag("A".repeat(129))] }],
    ["a null value", { source: "s", tags: [tag("A-1", null)] }],
    ["an object value", { source: "s", tags: [tag("A-1", { v: 1 })] }],
    ["a string value over 256 characters", { source: "s", tags: [tag("A-1", "x".repeat(257))] }],
    ["an unknown quality", { source: "s", tags: [tag("A-1", 1, { quality: "great" })] }],
    ["a unit over 32 characters", { source: "s", tags: [tag("A-1", 1, { unit: "u".repeat(33) })] }],
    ["a description over 256 characters", { source: "s", tags: [tag("A-1", 1, { description: "d".repeat(257) })] }],
    ["an unknown tag field", { source: "s", tags: [tag("A-1", 1, { setpoint: 5 })] }],
    ["a missing timestamp", { source: "s", tags: [{ name: "A-1", value: 1 }] }],
    ["a timestamp that is not ISO 8601", { source: "s", tags: [tag("A-1", 1, { timestamp: "yesterday" })] }],
    ["a numeric timestamp", { source: "s", tags: [tag("A-1", 1, { timestamp: Date.now() })] }],
  ])("refuses %s", async (_label, body) => {
    const harness = await start();
    const reply = await ingest(harness, body);
    expect(reply.status).toBe(400);
    expect(typeof reply.body.error).toBe("string");
    expect(harness.store.size()).toBe(0);
    expect(harness.published).toEqual([]);
  });

  it("refuses a non-finite number, which JSON cannot carry", async () => {
    const harness = await start();
    const response = await fetch(`${harness.url}/api/v2/tags/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": INGEST_KEY },
      body: `{"source":"s","tags":[{"name":"A-1","value":1e999,"timestamp":"${NOW()}"}]}`,
    });
    expect(response.status).toBe(400);
  });

  it("accepts an ISO timestamp with an offset", async () => {
    const harness = await start();
    const reply = await ingest(harness, {
      source: "s",
      tags: [tag("A-1", 1, { timestamp: "2026-01-01T12:00:00.000+02:00" })],
    });
    expect(reply.status).toBe(200);
    expect(harness.store.get("A-1")?.timestamp).toBe("2026-01-01T10:00:00.000Z");
  });

  it("reports a tag it could not store without failing the rest of the scan", async () => {
    const harness = await start();
    const farFuture = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const reply = await ingest(harness, {
      source: "s",
      tags: [tag("A-1", 1), tag("A-2", 2, { timestamp: farFuture })],
    });

    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      accepted: 1,
      rejected: [{ name: "A-2", reason: "timestamp too far in the future" }],
      tags: 1,
    });
    expect(harness.published).toHaveLength(1);
    expect(harness.published[0].map((update) => update.tagName)).toEqual(["A-1"]);
  });

  it("answers 200 when the values are stored but live fan-out fails", async () => {
    const harness = await start({ publishFails: true });
    const reply = await ingest(harness, { source: "s", tags: [tag("A-1", 7)] });
    expect(reply.status).toBe(200);
    expect(harness.store.get("A-1")?.value).toBe(7);
  });
});

describe("POST /api/v2/tags/ingest rate limit", () => {
  it("allows the configured number of requests a minute per key, then answers 429", async () => {
    const harness = await start({ ingestRequestsPerMinute: 3 });
    const body = { source: "s", tags: [tag("A-1")] };

    for (let request = 0; request < 3; request++) {
      expect((await ingest(harness, body, INGEST_KEY)).status).toBe(200);
    }
    expect((await ingest(harness, body, INGEST_KEY)).status).toBe(429);
    // Another key has its own budget.
    expect((await ingest(harness, body, ADMIN_KEY)).status).toBe(200);
  });

  it("does not spend a key's budget on unauthenticated requests", async () => {
    const harness = await start({ ingestRequestsPerMinute: 2 });
    const body = { source: "s", tags: [tag("A-1")] };

    for (let request = 0; request < 5; request++) {
      expect((await ingest(harness, body, null)).status).toBe(401);
      expect((await ingest(harness, body, WRITE_KEY)).status).toBe(403);
    }
    expect((await ingest(harness, body, INGEST_KEY)).status).toBe(200);
  });
});

describe("GET /api/v2/tags", () => {
  it("lists the latest value of every tag with its metadata and age", async () => {
    const harness = await start();
    await ingest(harness, {
      source: "plant7",
      tags: [tag("TT-2140", 166.2, { unit: "degF", description: "DT Dome Temperature" }), tag("M-1101", false)],
    });

    const reply = await get(harness, "/api/v2/tags");
    expect(reply.status).toBe(200);
    expect(reply.body.count).toBe(2);
    expect(Number.isNaN(Date.parse(reply.body.serverTime))).toBe(false);
    expect(reply.body.tags.map((entry: any) => entry.name)).toEqual(["M-1101", "TT-2140"]);
    expect(reply.body.tags[1]).toMatchObject({
      name: "TT-2140",
      value: 166.2,
      quality: "good",
      unit: "degF",
      description: "DT Dome Temperature",
      source: "plant7",
    });
    expect(reply.body.tags[1].ageMs).toBeGreaterThanOrEqual(0);
    expect(reply.body.tags[1].ageMs).toBeLessThan(5000);
  });

  it("needs a key when anonymous read is off", async () => {
    const harness = await start({ publicRead: false });
    expect((await get(harness, "/api/v2/tags", null)).status).toBe(401);
    expect((await get(harness, "/api/v2/tags/A-1/history", null)).status).toBe(401);
    expect((await get(harness, "/api/v2/tags", READ_KEY)).status).toBe(200);
  });

  it("is readable without a key when anonymous read is on", async () => {
    const harness = await start({ publicRead: true });
    await ingest(harness, { source: "s", tags: [tag("A-1", 5)] });

    expect((await get(harness, "/api/v2/tags", null)).status).toBe(200);
    expect((await get(harness, "/api/v2/tags/A-1/history?seconds=30", null)).status).toBe(200);
  });

  it("does not treat a bad key as anonymous on a public route", async () => {
    const harness = await start({ publicRead: true });
    expect((await get(harness, "/api/v2/tags", "not-a-key")).status).toBe(401);
    expect((await get(harness, "/api/v2/tags", "expired-key")).status).toBe(401);
  });
});

describe("GET /api/v2/tags/:name/history", () => {
  async function seeded(): Promise<Harness> {
    const harness = await start();
    const base = Date.now() - 20_000;
    for (let second = 0; second < 10; second++) {
      await ingest(harness, {
        source: "s",
        tags: [tag("FT-1", second, { unit: "gpm", timestamp: new Date(base + second * 1000).toISOString() })],
      });
    }
    return harness;
  }

  it("returns the samples inside the window, oldest first", async () => {
    const harness = await seeded();
    const reply = await get(harness, "/api/v2/tags/FT-1/history?seconds=4");

    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ name: "FT-1", unit: "gpm", seconds: 4 });
    expect(reply.body.points.map((point: [number, number]) => point[1])).toEqual([5, 6, 7, 8, 9]);
  });

  it("defaults to the smaller of ten minutes and the stored window", async () => {
    const harness = await seeded();
    const reply = await get(harness, "/api/v2/tags/FT-1/history");
    // This harness keeps 60 samples at one a second.
    expect(reply.body.seconds).toBe(60);
    expect(reply.body.points).toHaveLength(10);
  });

  it.each(["0", "-5", "61", "1.5", "abc", "1e3", "999999999999", ""])(
    "refuses seconds=%s",
    async (seconds) => {
      const harness = await seeded();
      const reply = await get(harness, `/api/v2/tags/FT-1/history?seconds=${seconds}`);
      expect(reply.status).toBe(400);
      expect(reply.body.error).toBe("seconds must be an integer between 1 and 60");
    },
  );

  it("accepts the bounds themselves", async () => {
    const harness = await seeded();
    expect((await get(harness, "/api/v2/tags/FT-1/history?seconds=1")).status).toBe(200);
    expect((await get(harness, "/api/v2/tags/FT-1/history?seconds=60")).status).toBe(200);
  });

  it("answers 404 for an unknown tag and 400 for a malformed name", async () => {
    const harness = await seeded();
    expect((await get(harness, "/api/v2/tags/NOPE-1/history")).status).toBe(404);
    expect((await get(harness, "/api/v2/tags/bad%20name/history")).status).toBe(400);
  });
});
