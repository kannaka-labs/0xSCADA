/**
 * Plant profile startup: one process, SQLite, no external services, serving
 * under a URL prefix with anonymous read of tag values switched on.
 *
 * The process is pointed at an unroutable NATS address and has the blockchain
 * off, so a wrong default can never reach a live service from a test run.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { WebSocket } from "ws";

const PORT = 5561;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const INGEST_KEY = randomBytes(24).toString("hex");
const READ_KEY = randomBytes(24).toString("hex");

/**
 * A client build left in dist/ fixes the prefix the server may serve it at,
 * so the test follows it when one is present.
 */
function prefix(): string {
  const info = path.resolve("dist/client/build-info.json");
  if (!existsSync(info)) return "/scada";
  const builtForRoot = JSON.parse(readFileSync(info, "utf8")).basePath === "/";
  return builtForRoot ? "" : "/scada";
}

const BASE = prefix();
const url = (p: string) => `${ORIGIN}${BASE}${p}`;

describe("plant profile startup", () => {
  let server: ChildProcess;
  let output = "";
  let workDir: string;

  beforeAll(async () => {
    workDir = mkdtempSync(path.join(tmpdir(), "oxscada-plant-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: "production",
      SCADA_PROFILE: "plant",
      BASE_PATH: BASE || "/",
      PLANT_PUBLIC_READ: "true",
      FRAME_ANCESTORS: "self",
      PORT: String(PORT),
      HOST: "127.0.0.1",
      SQLITE_DATABASE_PATH: path.join(workDir, "plant.sqlite"),
      API_KEYS: `${INGEST_KEY}:plant:tags.ingest,${READ_KEY}:reader:read`,
      NATS_URL: "nats://127.0.0.1:1",
      ENABLE_BLOCKCHAIN: "false",
      BLOCKCHAIN_ENABLED: "false",
    };
    for (const name of ["DATABASE_URL", "REDIS_HOST", "FLUX_URL", "PLANT_ENABLE"]) {
      delete env[name];
    }

    server = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout?.on("data", (chunk) => (output += chunk.toString()));
    server.stderr?.on("data", (chunk) => (output += chunk.toString()));

    for (let attempt = 0; attempt < 60; attempt++) {
      if (server.exitCode !== null) {
        throw new Error(`Server exited with code ${server.exitCode}\n${output.slice(-4000)}`);
      }
      try {
        if ((await fetch(url("/api/readyz"))).ok) return;
      } catch {
        // Not listening yet.
      }
      await sleep(1000);
    }
    throw new Error(`Server not ready within 60 seconds\n${output.slice(-4000)}`);
  }, 70_000);

  afterAll(async () => {
    if (server && server.exitCode === null) {
      const exited = new Promise<void>((resolve) => server.once("exit", () => resolve()));
      server.kill("SIGTERM");
      await Promise.race([exited, sleep(5000)]);
      if (server.exitCode === null) server.kill("SIGKILL");
    }
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // SQLite can hold the file briefly on Windows; the directory is in tmp.
    }
  });

  test("reports healthy with only the plant services", async () => {
    const response = await fetch(url("/api/health"));
    const body = await response.json();
    expect(response.ok, JSON.stringify(body)).toBe(true);
    expect(body.components?.database).toMatchObject({ healthy: true });

    const names = Object.keys(body.components ?? {});
    for (const absent of ["simulator", "agent-runtime", "multi-site-federation", "blockchain", "redis"]) {
      expect(names, `unstarted subsystem ${absent} must not be health-checked`).not.toContain(absent);
    }
  });

  test("starts none of the optional subsystems and never dials NATS", () => {
    expect(output).toContain("Runtime profile: plant");
    expect(output).not.toContain("swarm.ninja-portal.com");
    // Both outcomes of a connection attempt are logged with the word NATS.
    expect(output).not.toMatch(/NATS (connected|connection failed)/i);
  });

  test("does not mount routers whose service is not started", async () => {
    for (const route of ["/api/federation/status", "/api/agents", "/api/flux/status"]) {
      const response = await fetch(url(route), { headers: { "x-api-key": READ_KEY } });
      expect(response.status, route).toBe(404);
      expect(response.headers.get("content-type"), route).toContain("application/json");
    }
  });

  test("lands on the plant screen", async () => {
    const response = await fetch(url("/"), { redirect: "manual" });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`${BASE}/plant`);
    expect(response.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  });

  test.runIf(BASE !== "")("serves nothing outside the prefix but the liveness probe", async () => {
    expect((await fetch(`${ORIGIN}/api/health`)).status).toBe(404);
    expect((await fetch(`${ORIGIN}/`)).status).toBe(404);
    const alive = await fetch(`${ORIGIN}/healthz`);
    expect(alive.status).toBe(200);
  });

  test("anonymous read covers tag values and nothing else", async () => {
    expect((await fetch(url("/api/v2/tags"))).status).toBe(200);
    for (const route of ["/api/sites", "/api/alarm-correlation/alarms", "/api/v2/events"]) {
      expect((await fetch(url(route))).status, route).toBe(401);
    }
    const write = await fetch(url("/api/v2/tags/ingest"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "t", tags: [] }),
    });
    expect(write.status).toBe(401);
  });

  test("the tag stream opens without a key; the unified stream does not", async () => {
    const wsBase = `ws://127.0.0.1:${PORT}${BASE}`;
    const refused = await new Promise<number>((resolve, reject) => {
      const client = new WebSocket(`${wsBase}/ws`);
      client.once("open", () => reject(new Error("/ws opened without a key")));
      client.once("unexpected-response", (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      client.once("error", () => undefined);
    });
    expect(refused).toBe(401);

    const client = new WebSocket(`${wsBase}/ws/tags`);
    const messages: any[] = [];
    client.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
    await new Promise<void>((resolve, reject) => {
      client.once("open", resolve);
      client.once("error", reject);
    });
    try {
      client.send(JSON.stringify({ type: "subscribe", tags: ["*"] }));
      await sleep(300);

      const ingest = await fetch(url("/api/v2/tags/ingest"), {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": INGEST_KEY },
        body: JSON.stringify({
          source: "plant7",
          tags: [{ name: "FT-3250", value: 63.2, unit: "gpm", timestamp: new Date().toISOString() }],
        }),
      });
      expect(ingest.status).toBe(200);

      for (let attempt = 0; attempt < 30; attempt++) {
        if (JSON.stringify(messages).includes("FT-3250")) break;
        await sleep(100);
      }
      expect(JSON.stringify(messages)).toContain("FT-3250");
    } finally {
      client.close();
    }

    const history = await fetch(url("/api/v2/tags/FT-3250/history?seconds=60"));
    expect(history.status).toBe(200);
    expect((await history.json()).points).toHaveLength(1);
  });
});
