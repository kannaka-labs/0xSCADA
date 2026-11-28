/**
 * Tag ingest and read API.
 *
 *   POST /api/v2/tags/ingest          push live values (scope `tags.ingest`)
 *   GET  /api/v2/tags                 latest value and metadata of every tag
 *   GET  /api/v2/tags/:name/history   recent samples of one tag, for a trend
 *
 * This is how an external source of truth, such as a plant simulation, feeds
 * the dashboards: ingested values go to the same tag stream the built-in
 * simulator publishes to, so `/ws/tags` subscribers receive them.
 */

import { Router, type Request, type Response } from "express";
import { rateLimit as expressRateLimit } from "express-rate-limit";
import { z } from "zod";
import { fromZodError } from "zod-validation-error/v3";
import { rateLimitMiddleware } from "../middleware/api-gateway";
import {
  controlPlanePrincipal,
  requireControlPlaneAccess,
} from "../middleware/control-plane-auth";
import { tagStore, type TagStore, type TagRecord } from "../services/tag-store";
import { cachedEventBridge } from "../websocket/cached-event-bridge";
import type { TagUpdate } from "../websocket/tag-stream";

export const TAG_INGEST_SCOPE = "tags.ingest";
export const MAX_TAGS_PER_REQUEST = 500;
export const DEFAULT_HISTORY_SECONDS = 600;

// ── Schemas ────────────────────────────────────────────────────────────────

/**
 * Tag names appear in URLs (`/tags/:name/history`) and as WebSocket
 * subscription keys, so they are limited to characters that need no escaping
 * in either place. Instrument tags such as `FT-3250` and `M-1101.RUN` fit.
 */
const TagNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u, "must be letters, digits, '.', '_', ':' or '-'");

const TagInputSchema = z
  .object({
    name: TagNameSchema,
    value: z.union([z.number().finite(), z.boolean(), z.string().max(256)]),
    quality: z.enum(["good", "bad", "uncertain"]).optional(),
    unit: z.string().max(32).optional(),
    description: z.string().max(256).optional(),
    processArea: z.string().min(1).max(64).optional(),
    timestamp: z.string().datetime({ offset: true }),
  })
  .strict();

const IngestSchema = z
  .object({
    source: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u, "must be letters, digits, '.', '_', ':' or '-'"),
    tags: z.array(TagInputSchema).min(1).max(MAX_TAGS_PER_REQUEST),
  })
  .strict();

// ── Router ─────────────────────────────────────────────────────────────────

export interface TagRouteDependencies {
  store: TagStore;
  /** Fan a batch out to live subscribers. */
  publish: (updates: TagUpdate[]) => void | Promise<void>;
  /** Ingest requests allowed per API key per minute. */
  ingestRequestsPerMinute: number;
}

function ingestRateFromEnv(): number {
  const raw = process.env.TAG_INGEST_RATE_LIMIT?.trim();
  if (!raw) return 180;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100_000) {
    throw new Error("TAG_INGEST_RATE_LIMIT must be an integer between 1 and 100000");
  }
  return parsed;
}

function toWire(record: TagRecord, now: number): Record<string, unknown> {
  return {
    name: record.name,
    value: record.value,
    quality: record.quality,
    timestamp: record.timestamp,
    ageMs: Math.max(0, now - record.receivedAt),
    source: record.source,
    unit: record.unit,
    description: record.description,
    processArea: record.processArea,
  };
}

/**
 * Send JSON without going through `res.json`. The request logger records the
 * body of every `res.json` call, and a tag list or a trend series is tens of
 * kilobytes that would be written to the log on every read.
 */
function sendLargeJson(res: Response, body: unknown): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

export function createTagRoutes(dependencies: TagRouteDependencies): Router {
  const { store, publish, ingestRequestsPerMinute } = dependencies;
  const router = Router();

  const requireIngest = requireControlPlaneAccess({ scopes: [TAG_INGEST_SCOPE] });

  // One request a second is the expected cadence; the default of 180 a minute
  // leaves room for retries and a second source without letting a runaway
  // client fill the stream. Keyed by the authenticated key name, after the
  // auth guard, so anonymous traffic cannot spend a source's budget.
  //
  // Two limiters for the reason documented in middleware/api-gateway.ts: the
  // hand-rolled one can be Redis-backed, the express-rate-limit one is the
  // only kind static analysis recognises.
  const ingestKey = (req: Request) => `tag-ingest:${controlPlanePrincipal(req).name}`;
  const ingestRateLimit = rateLimitMiddleware({
    windowMs: 60_000,
    maxRequests: ingestRequestsPerMinute,
    keyExtractor: ingestKey,
  });
  const scannerVisibleIngestLimit = expressRateLimit({
    windowMs: 60_000,
    limit: ingestRequestsPerMinute,
    keyGenerator: ingestKey,
    standardHeaders: false,
    legacyHeaders: false,
  });

  router.post(
    "/ingest",
    requireIngest,
    ingestRateLimit,
    scannerVisibleIngestLimit,
    async (req, res) => {
      const parsed = IngestSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: fromZodError(parsed.error).message });
      }

      const outcome = store.ingest(
        parsed.data.source,
        parsed.data.tags.map((tag) => ({
          name: tag.name,
          value: tag.value,
          quality: tag.quality,
          unit: tag.unit,
          description: tag.description,
          processArea: tag.processArea,
          timestampMs: Date.parse(tag.timestamp),
        })),
      );

      if (outcome.accepted.length > 0) {
        try {
          await publish(
            outcome.accepted.map((record) => ({
              tagName: record.name,
              value: record.value,
              quality: record.quality,
              timestamp: record.timestamp,
            })),
          );
        } catch {
          // The values are stored and readable over REST. A fan-out failure
          // must not make the source retry and double-record the scan.
        }
      }

      res.json({
        accepted: outcome.accepted.length,
        rejected: outcome.rejected,
        tags: store.size(),
      });
    },
  );

  router.get("/", (_req, res) => {
    const now = Date.now();
    const tags = store.list().map((record) => toWire(record, now));
    sendLargeJson(res, {
      serverTime: new Date(now).toISOString(),
      count: tags.length,
      tags,
    });
  });

  router.get("/:name/history", (req, res) => {
    const name = TagNameSchema.safeParse(req.params.name);
    if (!name.success) {
      return res.status(400).json({ error: "Invalid tag name" });
    }

    const maxSeconds = store.historyWindowSeconds;
    let seconds = Math.min(DEFAULT_HISTORY_SECONDS, maxSeconds);
    if (req.query.seconds !== undefined) {
      const raw = typeof req.query.seconds === "string" ? req.query.seconds : "";
      const requested = /^\d{1,9}$/u.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
      if (!Number.isInteger(requested) || requested < 1 || requested > maxSeconds) {
        return res.status(400).json({
          error: `seconds must be an integer between 1 and ${maxSeconds}`,
        });
      }
      seconds = requested;
    }

    const history = store.getHistory(name.data, seconds);
    if (!history) {
      return res.status(404).json({ error: `Tag ${name.data} is not known` });
    }
    sendLargeJson(res, {
      name: history.name,
      unit: history.unit,
      seconds,
      serverTime: new Date().toISOString(),
      points: history.points,
    });
  });

  return router;
}

export const tagRoutes = createTagRoutes({
  store: tagStore,
  publish: (updates) => cachedEventBridge.publishTagBatch(updates),
  ingestRequestsPerMinute: ingestRateFromEnv(),
});
