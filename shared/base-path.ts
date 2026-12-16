/**
 * URL path prefix handling shared by the server, the client build
 * (vite.config.ts) and the browser bundle, so a prefix can never be spelled
 * two ways between the build and the process that serves it.
 */

/**
 * Normalise a path prefix to `/` or `/segment[/segment...]` with no trailing
 * slash. Malformed input throws: a prefix that silently fell back to `/`
 * would serve the application at the wrong address.
 */
export function normalizeBasePath(raw: string | undefined | null): string {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "" || trimmed === "/") return "/";
  const stripped = trimmed.replace(/^\/+/u, "").replace(/\/+$/u, "");
  const segments = stripped.split("/");
  for (const segment of segments) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(segment)) {
      throw new Error(
        `BASE_PATH segment "${segment}" is not allowed: use letters, digits, ` +
          '".", "_" and "-", starting with a letter or digit',
      );
    }
  }
  return `/${segments.join("/")}`;
}

/** Join a normalised prefix and an absolute application path such as `/ws/tags`. */
export function withBasePath(base: string, path: string): string {
  return base === "/" ? path : `${base}${path}`;
}
