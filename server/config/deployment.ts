/**
 * Deployment shape read from the environment: runtime profile, URL path
 * prefix, framing policy, and proxy trust.
 *
 * Every function takes the environment as an argument so tests can exercise a
 * configuration without mutating `process.env`, and every malformed value
 * throws. A deployment that silently fell back to defaults would come up
 * looking healthy while serving the wrong surface.
 */

import { normalizeBasePath, withBasePath } from "../../shared/base-path";

// ── Runtime profile ────────────────────────────────────────────────────────

/**
 * `full` is the historical behaviour: every subsystem in one process.
 * `plant` starts only what an operations SCADA needs (HTTP, both WebSocket
 * streams, the tag store, alarm correlation, events) so the process fits on a
 * small single-core host beside other applications.
 */
export type RuntimeProfile = "full" | "plant";

/**
 * Subsystems the plant profile leaves off unless `PLANT_ENABLE` names them.
 * The full profile starts all of them and ignores `PLANT_ENABLE`.
 *
 *   federation  multi-site federation runtime
 *   agents      default AI agents
 *   protocols   Sparkplug B, GOOSE, OPC-UA, Modbus and DNP3 listeners
 *   flux        Flux state engine integration
 *   simulator   built-in field simulator
 *   nats        NATS event publisher
 *   edge        edge store-and-forward queue and its upstream bindings
 *   bridges     event-anchor and state-sync bridges, validator liveness
 *   scaling     horizontal-scaling and zero-downtime-upgrade runtimes
 *   blueprints  blueprint control loop and safety host
 */
export const OPTIONAL_PLANT_SUBSYSTEMS = Object.freeze([
  "federation",
  "agents",
  "protocols",
  "flux",
  "simulator",
  "nats",
  "edge",
  "bridges",
  "scaling",
  "blueprints",
] as const);

export type OptionalPlantSubsystem = (typeof OPTIONAL_PLANT_SUBSYSTEMS)[number];

export function runtimeProfile(env: NodeJS.ProcessEnv = process.env): RuntimeProfile {
  const configured = env.SCADA_PROFILE?.trim().toLowerCase();
  if (!configured || configured === "full") return "full";
  if (configured === "plant") return "plant";
  throw new Error('SCADA_PROFILE must be either "full" or "plant"');
}

export function isPlantProfile(env: NodeJS.ProcessEnv = process.env): boolean {
  return runtimeProfile(env) === "plant";
}

function plantEnabledSubsystems(env: NodeJS.ProcessEnv): Set<OptionalPlantSubsystem> {
  const enabled = new Set<OptionalPlantSubsystem>();
  for (const raw of (env.PLANT_ENABLE ?? "").split(",")) {
    const name = raw.trim().toLowerCase();
    if (!name) continue;
    if (!(OPTIONAL_PLANT_SUBSYSTEMS as readonly string[]).includes(name)) {
      throw new Error(
        `PLANT_ENABLE names an unknown subsystem "${name}". ` +
          `Known: ${OPTIONAL_PLANT_SUBSYSTEMS.join(", ")}`,
      );
    }
    enabled.add(name as OptionalPlantSubsystem);
  }
  return enabled;
}

/**
 * Whether this process starts an optional subsystem. Always true in the full
 * profile, so code guarded by this behaves exactly as it did before the
 * profile existed.
 */
export function startsSubsystem(
  name: OptionalPlantSubsystem,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isPlantProfile(env)) return true;
  return plantEnabledSubsystems(env).has(name);
}

/**
 * Managed services (keys of `MANAGED_SERVICES`) the plant profile boots. The
 * rest back routers the profile does not mount.
 */
export const PLANT_MANAGED_SERVICES = Object.freeze(["alarmCorrelation"] as const);

/**
 * Anonymous read access to live plant data. Honoured only in the plant
 * profile: the full profile exposes far more than tag values, and a flag
 * meant for a game's spectators must not open that surface.
 */
export function plantPublicRead(env: NodeJS.ProcessEnv = process.env): boolean {
  const configured = env.PLANT_PUBLIC_READ?.trim().toLowerCase();
  if (!configured || configured === "false") return false;
  if (configured !== "true") {
    throw new Error('PLANT_PUBLIC_READ must be either "true" or "false"');
  }
  return isPlantProfile(env);
}

// ── URL path prefix ────────────────────────────────────────────────────────

export { normalizeBasePath, withBasePath };

export function basePath(env: NodeJS.ProcessEnv = process.env): string {
  return normalizeBasePath(env.BASE_PATH);
}

// ── Framing policy ─────────────────────────────────────────────────────────

export interface FramePolicy {
  /** Value for `X-Frame-Options`, or null when the header must be omitted. */
  xFrameOptions: "DENY" | "SAMEORIGIN" | null;
  /** Source list for the CSP `frame-ancestors` directive, or null for none. */
  frameAncestors: string | null;
}

const ORIGIN_PATTERN = /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/u;

/**
 * Unset keeps the historical `X-Frame-Options: DENY` and adds nothing to the
 * CSP. `self` allows same-origin framing. A list of origins (optionally with
 * `self`) is expressed through `frame-ancestors` alone, because
 * `X-Frame-Options` cannot name an origin and `SAMEORIGIN` would block the
 * very origins the list allows.
 */
export function framePolicy(env: NodeJS.ProcessEnv = process.env): FramePolicy {
  const configured = env.FRAME_ANCESTORS?.trim();
  if (!configured) return { xFrameOptions: "DENY", frameAncestors: null };
  if (configured.toLowerCase() === "none") {
    return { xFrameOptions: "DENY", frameAncestors: "'none'" };
  }

  const sources: string[] = [];
  let allowsSelf = false;
  for (const raw of configured.split(/[\s,]+/u)) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry.toLowerCase() === "self" || entry.toLowerCase() === "'self'") {
      allowsSelf = true;
      continue;
    }
    if (!ORIGIN_PATTERN.test(entry)) {
      throw new Error(
        `FRAME_ANCESTORS entry "${entry}" is not "self" or an origin such as ` +
          "https://game.example.com",
      );
    }
    sources.push(entry.toLowerCase());
  }

  if (!allowsSelf && sources.length === 0) {
    throw new Error("FRAME_ANCESTORS is set but names no ancestor");
  }
  if (allowsSelf && sources.length === 0) {
    return { xFrameOptions: "SAMEORIGIN", frameAncestors: "'self'" };
  }
  return {
    xFrameOptions: null,
    frameAncestors: [...(allowsSelf ? ["'self'"] : []), ...sources].join(" "),
  };
}

// ── Proxy trust ────────────────────────────────────────────────────────────

/**
 * Value for Express's `trust proxy` setting, or undefined to leave it off.
 *
 * Rate limits are keyed by client address. Behind a reverse proxy every
 * request arrives from the proxy's address, so all users would share one
 * bucket unless the proxy's `X-Forwarded-For` is trusted. That header is
 * attacker-controlled when the service is reachable directly, which is why
 * trust is never assumed.
 */
export function trustProxySetting(
  env: NodeJS.ProcessEnv = process.env,
): string | number | boolean | undefined {
  const configured = env.TRUST_PROXY?.trim();
  if (!configured || configured.toLowerCase() === "false") return undefined;
  if (configured.toLowerCase() === "true") return true;
  if (/^\d+$/u.test(configured)) return Number.parseInt(configured, 10);
  return configured;
}
