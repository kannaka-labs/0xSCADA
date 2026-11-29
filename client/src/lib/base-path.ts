/// <reference types="vite/client" />
/**
 * The URL prefix this bundle was built for (BASE_PATH at build time, `/` by
 * default). Every same-origin URL the client forms goes through here, so the
 * application works unchanged behind a reverse proxy that serves it under a
 * path such as `/scada`.
 *
 * `import.meta.env.BASE_URL` is a path fixed by the build, never a host: the
 * client still talks only to its own origin.
 */

import { normalizeBasePath, withBasePath } from "@shared/base-path";

export const BASE_PATH = normalizeBasePath(import.meta.env.BASE_URL);

/** Prefix an absolute application path such as `/api/sites` or `/plant`. */
export function appPath(path: string, base: string = BASE_PATH): string {
  return withBasePath(base, path);
}

/** True for `/api`, `/api/...` and `/api?...`, the unprefixed API paths. */
export function isApiPath(path: string): boolean {
  return path.startsWith("/api") &&
    (path.length === 4 || path[4] === "/" || path[4] === "?");
}

/** Same-origin WebSocket URL for an application path such as `/ws/tags`. */
export function webSocketUrl(
  path: string,
  location: Pick<Location, "protocol" | "host"> = window.location,
  base: string = BASE_PATH,
): string {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${location.host}${withBasePath(base, path)}`;
}
