/**
 * FRAME_ANCESTORS: who may embed the application, expressed consistently in
 * `X-Frame-Options` and the CSP `frame-ancestors` directive.
 */

import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { framePolicy } from "../../config/deployment";
import { createSecurityHeaders, securityHeaders } from "../security";

let server: Server | undefined;
const originalNodeEnv = process.env.NODE_ENV;

afterEach(async () => {
  process.env.NODE_ENV = originalNodeEnv;
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

async function headersFor(middleware: express.RequestHandler): Promise<Headers> {
  const app = express();
  app.use(middleware);
  app.get("/", (_req, res) => res.send("ok"));
  server = createServer(app);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const port = (server!.address() as AddressInfo).port;
  const response = await fetch(`http://127.0.0.1:${port}/`);
  return response.headers;
}

describe("frame headers", () => {
  it("denies framing by default, exactly as before the setting existed", async () => {
    const headers = await headersFor(securityHeaders);
    expect(headers.get("x-frame-options")).toBe("DENY");
    expect(headers.get("content-security-policy")).toBe("default-src 'self'");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("denies framing when FRAME_ANCESTORS is unset", async () => {
    const headers = await headersFor(createSecurityHeaders(framePolicy({})));
    expect(headers.get("x-frame-options")).toBe("DENY");
    expect(headers.get("content-security-policy")).toBe("default-src 'self'");
  });

  it("allows same-origin framing for self", async () => {
    const headers = await headersFor(
      createSecurityHeaders(framePolicy({ FRAME_ANCESTORS: "self" })),
    );
    expect(headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(headers.get("content-security-policy")).toBe(
      "default-src 'self'; frame-ancestors 'self'",
    );
  });

  it("drops X-Frame-Options for an origin list, which it cannot express", async () => {
    const headers = await headersFor(
      createSecurityHeaders(
        framePolicy({ FRAME_ANCESTORS: "self,https://alarmstate.example.com" }),
      ),
    );
    expect(headers.has("x-frame-options")).toBe(false);
    expect(headers.get("content-security-policy")).toBe(
      "default-src 'self'; frame-ancestors 'self' https://alarmstate.example.com",
    );
  });

  it("adds frame-ancestors to the development policy as well", async () => {
    process.env.NODE_ENV = "development";
    const headers = await headersFor(
      createSecurityHeaders(framePolicy({ FRAME_ANCESTORS: "self" })),
    );
    const csp = headers.get("content-security-policy") ?? "";
    expect(csp).toContain("'unsafe-inline'");
    expect(csp.endsWith("; frame-ancestors 'self'")).toBe(true);
  });

  it("the production policy has no allowance for inline script or style", async () => {
    process.env.NODE_ENV = "production";
    const headers = await headersFor(
      createSecurityHeaders(framePolicy({ FRAME_ANCESTORS: "self" })),
    );
    expect(headers.get("content-security-policy")).not.toMatch(/unsafe-inline|unsafe-eval/);
  });
});
