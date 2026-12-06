/**
 * Connection options for the swarm bus, built from the environment.
 *
 * The swarm refuses anonymous publishes on `scada.events`, so a node that
 * connects without credentials is connected but silent: every event is
 * dropped by the broker. NATS_USER / NATS_PASSWORD give the node its own
 * scoped swarm user.
 *
 * Credentials never go in the URL: nats.js does not read them from there,
 * and the URL is logged on connect and on failure.
 */

export const DEFAULT_NATS_URL = "nats://swarm.ninja-portal.com:4222";

export interface NatsConnectSettings {
  servers: string;
  name: string;
  user?: string;
  pass?: string;
}

export function natsConnectOptions(env: NodeJS.ProcessEnv = process.env): NatsConnectSettings {
  const opts: NatsConnectSettings = {
    servers: (env.NATS_URL || "").trim() || DEFAULT_NATS_URL,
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

/** The URL as it may appear in a log line: any userinfo is removed. */
export function redactNatsUrl(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, "$1");
}
