/**
 * Serve the whole application under a URL path prefix.
 *
 * The prefix is removed from the request target before Express sees it, so
 * every route, authorization policy and public-route allowlist keeps matching
 * the unprefixed `/api/...` paths they were written against. Mounting the app
 * as an Express sub-application would instead put the prefix into
 * `req.baseUrl`, which the mutation policy matches on, and silently downgrade
 * every narrowly scoped route to the default `write` policy.
 */

import type { IncomingMessage, RequestListener, ServerResponse } from "http";

/** Liveness path answered outside the prefix, for the host's supervisor. */
export const EXTERNAL_HEALTH_PATH = "/healthz";

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(payload);
}

/**
 * The request path with dot segments resolved, plus the raw query string.
 * Returns null for a target that is not a usable path.
 */
function parseTarget(req: IncomingMessage): { pathname: string; search: string } | null {
  try {
    // The URL parser resolves `..` and percent-encoded dot segments, so the
    // prefix check below runs on the path the router would actually see.
    const parsed = new URL(req.url ?? "/", "http://base-path.invalid");
    return { pathname: parsed.pathname, search: parsed.search };
  } catch {
    return null;
  }
}

/**
 * Remove `base` from a pathname. Returns null when the pathname is outside
 * the prefix. `/scada` and `/scada/` both map to `/`.
 */
export function stripBasePath(base: string, pathname: string): string | null {
  if (base === "/") return pathname;
  if (pathname === base) return "/";
  if (pathname.startsWith(`${base}/`)) return pathname.slice(base.length);
  return null;
}

/**
 * Wrap an application so it is reachable only under `base`. With the default
 * `/` the application is returned untouched.
 */
export function createBasePathListener(
  base: string,
  app: RequestListener,
): RequestListener {
  if (base === "/") return app;

  return (req, res) => {
    const target = parseTarget(req);
    if (!target) {
      sendJson(res, 400, { error: "Bad request target" });
      return;
    }

    const inner = stripBasePath(base, target.pathname);
    if (inner !== null) {
      req.url = `${inner}${target.search}`;
      app(req, res);
      return;
    }

    if (
      target.pathname === EXTERNAL_HEALTH_PATH &&
      (req.method === "GET" || req.method === "HEAD")
    ) {
      sendJson(res, 200, { status: "alive" });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  };
}
