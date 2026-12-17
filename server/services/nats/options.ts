/**
 * Connection options for the swarm bus, built from the environment.
 *
 * The swarm refuses anonymous publishes on `scada.events`, so a node that
 * connects without credentials is connected but silent: every event is
 * dropped by the broker. NATS_USER / NATS_PASSWORD give the node its own
 * scoped swarm user.
 *
 * The bus is opt-in (#738): there is no default server. With NATS_URL unset
 * `servers` is empty and the publisher does not connect.
 *
 * Credentials never go in the URL: nats.js does not read them from there,
 * and the URL is logged on connect and on failure.
 */

export interface NatsConnectSettings {
  servers: string;
  name: string;
  user?: string;
  pass?: string;
}

export function natsConnectOptions(env: NodeJS.ProcessEnv = process.env): NatsConnectSettings {
  const opts: NatsConnectSettings = {
    servers: (env.NATS_URL || "").trim(),
    name: (env.NATS_CLIENT_NAME || "").trim() || "0xscada",
  };
  const user = (env.NATS_USER || "").trim();
  const pass = env.NATS_PASSWORD || "";
  if (user && pass) {
    opts.user = user;
    opts.pass = pass;
  }
  return opts;
}

/**
 * The URL as it may appear in a log line: userinfo is removed.
 *
 * Every entry of the (possibly comma-separated) server list is handled on its
 * own: the authority is whatever follows an optional `scheme://` and precedes
 * the first `/`, `?` or `#`, and everything up to its LAST `@` is dropped. The
 * tail is left byte-for-byte alone, so an `@` outside the authority - or a
 * credential-less URL without a scheme - cannot be mistaken for credentials.
 */
export function redactNatsUrl(url: string): string {
  return url
    .split(",")
    .map((entry) => {
      const server = entry.trim();
      const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(server);
      const authorityStart = scheme ? scheme[0].length : 0;
      const rest = server.slice(authorityStart);
      const boundary = rest.search(/[/?#]/);
      const authority = boundary === -1 ? rest : rest.slice(0, boundary);
      const tail = boundary === -1 ? "" : rest.slice(boundary);
      const at = authority.lastIndexOf("@");
      if (at === -1) return server;
      return `${server.slice(0, authorityStart)}${authority.slice(at + 1)}${tail}`;
    })
    .join(", ");
}
