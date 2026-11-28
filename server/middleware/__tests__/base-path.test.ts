/**
 * BASE_PATH: the application is reachable only under its prefix, and the
 * prefix never weakens an authorization decision made on unprefixed paths.
 */

import express from "express";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { setupApiGateway, type ApiKeyRecord } from "../api-gateway";
import { createBasePathListener, stripBasePath } from "../base-path";
import { createSecurityHeaders } from "../security";
import { framePolicy } from "../../config/deployment";

const records: ApiKeyRecord[] = [
  { key: "write-key", name: "writer", scopes: ["write"], createdAt: new Date() },
  { key: "ingest-key", name: "plant", scopes: ["tags.ingest"], createdAt: new Date() },
];

let server: Server | undefined;

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

async function start(base: string): Promise<number> {
  const app = express();
  app.use(createSecurityHeaders(framePolicy({ FRAME_ANCESTORS: "self" })));
  app.use(express.json());
  setupApiGateway(app, {
    enableApiKeyAuth: true,
    apiKeys: new Map(records.map((record) => [record.key, record])),
  });
  app.get("/api/healthz", (_req, res) => res.json({ status: "alive" }));
  app.get("/api/echo", (req, res) =>
    res.json({ url: req.url, originalUrl: req.originalUrl, query: req.query }),
  );
  app.post("/api/v2/tags/ingest", (_req, res) => res.json({ reached: "ingest" }));
  app.post("/api/sites", (_req, res) => res.json({ reached: "sites" }));
  app.get("*", (_req, res) => res.type("html").send("<!doctype html><title>ui</title>"));

  server = createServer(createBasePathListener(base, app));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return (server!.address() as AddressInfo).port;
}

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/**
 * Raw request, so the path reaches the server exactly as written. `fetch`
 * normalises dot segments before sending and would hide a traversal attempt.
 */
function send(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: options.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

describe("stripBasePath", () => {
  it("leaves every path alone at the root", () => {
    expect(stripBasePath("/", "/api/health")).toBe("/api/health");
    expect(stripBasePath("/", "/")).toBe("/");
  });

  it("maps the prefix itself to the application root", () => {
    expect(stripBasePath("/scada", "/scada")).toBe("/");
    expect(stripBasePath("/scada", "/scada/")).toBe("/");
    expect(stripBasePath("/scada", "/scada/api/health")).toBe("/api/health");
  });

  it("does not treat a longer first segment as the prefix", () => {
    expect(stripBasePath("/scada", "/scadax/api")).toBeNull();
    expect(stripBasePath("/scada", "/api/health")).toBeNull();
    expect(stripBasePath("/scada", "/")).toBeNull();
  });
});

describe("serving at the root (BASE_PATH unset)", () => {
  it("returns the application untouched", () => {
    const app = express();
    expect(createBasePathListener("/", app)).toBe(app);
  });

  it("serves the UI and the API where they always were", async () => {
    const port = await start("/");
    expect((await send(port, "/")).status).toBe(200);
    expect((await send(port, "/api/healthz")).status).toBe(200);
    // No prefix means no prefixed routes: the SPA fallback answers.
    expect((await send(port, "/scada/api/healthz")).headers["content-type"]).toMatch(/html/);
  });
});

describe("serving under /scada", () => {
  it("serves the UI at the prefix, with and without the trailing slash", async () => {
    const port = await start("/scada");
    for (const path of ["/scada", "/scada/", "/scada/plant"]) {
      const reply = await send(port, path);
      expect(reply.status, path).toBe(200);
      expect(reply.headers["content-type"], path).toMatch(/html/);
    }
  });

  it("serves the API under the prefix and shows handlers the unprefixed URL", async () => {
    const port = await start("/scada");
    expect((await send(port, "/scada/api/healthz")).status).toBe(200);

    const echo = await send(port, "/scada/api/echo?seconds=60&tag=FT-3250", {
      headers: { "x-api-key": "write-key" },
    });
    expect(JSON.parse(echo.body)).toEqual({
      url: "/api/echo?seconds=60&tag=FT-3250",
      originalUrl: "/api/echo?seconds=60&tag=FT-3250",
      query: { seconds: "60", tag: "FT-3250" },
    });
  });

  it("serves nothing outside the prefix except the liveness probe", async () => {
    const port = await start("/scada");
    for (const path of ["/", "/api/healthz", "/api/echo", "/plant", "/scadax/", "/assets/x.js"]) {
      const reply = await send(port, path);
      expect(reply.status, path).toBe(404);
      expect(reply.headers["x-content-type-options"], path).toBe("nosniff");
    }

    const health = await send(port, "/healthz");
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ status: "alive" });
    expect((await send(port, "/healthz", { method: "POST" })).status).toBe(404);
  });

  it("does not let dot segments reach outside or back inside the prefix", async () => {
    const port = await start("/scada");
    // Resolves to /api/healthz, which is outside the prefix.
    expect((await send(port, "/scada/../api/healthz")).status).toBe(404);
    expect((await send(port, "/scada/%2e%2e/api/healthz")).status).toBe(404);
    // Resolves to /scada/api/healthz, which is inside it.
    expect((await send(port, "/x/../scada/api/healthz")).status).toBe(200);
  });

  it("keeps API-key authentication in force under the prefix", async () => {
    const port = await start("/scada");
    expect((await send(port, "/scada/api/echo")).status).toBe(401);
    expect(
      (await send(port, "/scada/api/echo", { headers: { "x-api-key": "nope" } })).status,
    ).toBe(401);
  });

  it("applies the narrow mutation policy, not the default one, under the prefix", async () => {
    const port = await start("/scada");
    const post = (path: string, key: string) =>
      send(port, path, {
        method: "POST",
        headers: { "x-api-key": key, "content-type": "application/json" },
        body: "{}",
      });

    // A generic write key must not be able to feed process data.
    const refused = await post("/scada/api/v2/tags/ingest", "write-key");
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body)).toMatchObject({ policy: "tag-ingest" });

    expect((await post("/scada/api/v2/tags/ingest", "ingest-key")).status).toBe(200);
    // And the ingest key is not a general write key.
    expect((await post("/scada/api/sites", "ingest-key")).status).toBe(403);
    expect((await post("/scada/api/sites", "write-key")).status).toBe(200);
  });

  it("sends the frame headers on prefixed responses", async () => {
    const port = await start("/scada");
    const reply = await send(port, "/scada/");
    expect(reply.headers["x-frame-options"]).toBe("SAMEORIGIN");
    expect(reply.headers["content-security-policy"]).toBe(
      "default-src 'self'; frame-ancestors 'self'",
    );
  });
});
