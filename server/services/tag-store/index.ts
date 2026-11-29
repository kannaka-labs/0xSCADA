/**
 * Tag store: the latest value of every ingested tag, its metadata, and a short
 * ring history per tag for trend lines.
 *
 * Everything is in memory and bounded. The store is the read side of
 * `POST /api/v2/tags/ingest`; live fan-out to WebSocket clients is done by the
 * route through the cached event bridge, not here.
 *
 * Memory: a history ring is two Float64Arrays of `historyCapacity` entries,
 * allocated when a tag first reports a number or a boolean. At the defaults
 * (1800 samples) that is 28.8 kB per tag: about 2.9 MB for 100 tags, and at
 * most 28.8 MB if all 1000 permitted tags carry history.
 */

export type TagQuality = "good" | "bad" | "uncertain";
export type TagScalar = number | boolean | string;

export interface TagSample {
  name: string;
  value: TagScalar;
  quality?: TagQuality;
  unit?: string;
  description?: string;
  processArea?: string;
  /** Source time, milliseconds since the epoch. */
  timestampMs: number;
}

export interface TagRecord {
  name: string;
  value: TagScalar;
  quality: TagQuality;
  /** Source time as an ISO string. */
  timestamp: string;
  /** Server clock when the value arrived, milliseconds since the epoch. */
  receivedAt: number;
  source: string;
  unit?: string;
  description?: string;
  processArea?: string;
}

export interface TagRejection {
  name: string;
  reason: string;
}

export interface TagIngestOutcome {
  accepted: TagRecord[];
  rejected: TagRejection[];
}

export interface TagHistory {
  name: string;
  unit?: string;
  /** `[timestampMs, value]`, oldest first. Booleans are stored as 0 and 1. */
  points: Array<[number, number]>;
}

export interface TagStoreOptions {
  /** Distinct tag names kept. A new name beyond this is rejected. */
  maxTags?: number;
  /** Samples kept per tag. */
  historyCapacity?: number;
  /** Minimum spacing between stored samples. */
  sampleIntervalMs?: number;
  /** A source timestamp further ahead of the server clock is rejected. */
  maxFutureSkewMs?: number;
  now?: () => number;
}

export const DEFAULT_MAX_TAGS = 1000;
export const DEFAULT_HISTORY_CAPACITY = 1800;
export const DEFAULT_SAMPLE_INTERVAL_MS = 1000;
export const DEFAULT_MAX_FUTURE_SKEW_MS = 60 * 60 * 1000;

/** Fixed-size ring of `[time, value]` pairs with strictly increasing time. */
class HistoryRing {
  private readonly times: Float64Array;
  private readonly values: Float64Array;
  private start = 0;
  private length = 0;
  /** Time of the first sample since the ring was last empty. */
  private anchor = 0;

  constructor(private readonly capacity: number) {
    this.times = new Float64Array(capacity);
    this.values = new Float64Array(capacity);
  }

  private index(offset: number): number {
    return (this.start + offset) % this.capacity;
  }

  lastTime(): number | undefined {
    return this.length === 0 ? undefined : this.times[this.index(this.length - 1)];
  }

  clear(): void {
    this.start = 0;
    this.length = 0;
  }

  /**
   * Which sampling slot a time falls in. Slots are centred on multiples of
   * the interval counted from the first sample, so a source scanning at the
   * interval lands one sample in each slot however its timer jitters.
   */
  slotOf(time: number, intervalMs: number): number {
    return Math.round((time - this.anchor) / intervalMs);
  }

  push(time: number, value: number): void {
    if (this.length === 0) this.anchor = time;
    if (this.length < this.capacity) {
      const slot = this.index(this.length);
      this.times[slot] = time;
      this.values[slot] = value;
      this.length++;
      return;
    }
    // Full: the oldest slot becomes the newest.
    this.times[this.start] = time;
    this.values[this.start] = value;
    this.start = (this.start + 1) % this.capacity;
  }

  replaceLast(time: number, value: number): void {
    if (this.length === 0) return;
    const slot = this.index(this.length - 1);
    this.times[slot] = time;
    this.values[slot] = value;
  }

  since(cutoff: number): Array<[number, number]> {
    const points: Array<[number, number]> = [];
    for (let offset = 0; offset < this.length; offset++) {
      const slot = this.index(offset);
      if (this.times[slot] >= cutoff) points.push([this.times[slot], this.values[slot]]);
    }
    return points;
  }
}

function numericValue(value: TagScalar): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value ? 1 : 0;
  return null;
}

export class TagStore {
  private readonly latest = new Map<string, TagRecord>();
  private readonly history = new Map<string, HistoryRing>();
  private readonly maxTags: number;
  private readonly historyCapacity: number;
  private readonly sampleIntervalMs: number;
  private readonly maxFutureSkewMs: number;
  private readonly now: () => number;

  constructor(options: TagStoreOptions = {}) {
    this.maxTags = options.maxTags ?? DEFAULT_MAX_TAGS;
    this.historyCapacity = options.historyCapacity ?? DEFAULT_HISTORY_CAPACITY;
    this.sampleIntervalMs = options.sampleIntervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS;
    this.maxFutureSkewMs = options.maxFutureSkewMs ?? DEFAULT_MAX_FUTURE_SKEW_MS;
    this.now = options.now ?? Date.now;
    if (!Number.isInteger(this.maxTags) || this.maxTags < 1) {
      throw new Error("TagStore maxTags must be a positive integer");
    }
    if (!Number.isInteger(this.historyCapacity) || this.historyCapacity < 1) {
      throw new Error("TagStore historyCapacity must be a positive integer");
    }
  }

  /** Longest window the history can cover, in seconds. */
  get historyWindowSeconds(): number {
    return Math.floor((this.historyCapacity * this.sampleIntervalMs) / 1000);
  }

  /**
   * Record one batch from one source. Each sample is accepted or rejected on
   * its own, so one bad tag never discards the rest of a scan.
   */
  ingest(source: string, samples: readonly TagSample[]): TagIngestOutcome {
    const receivedAt = this.now();
    const accepted: TagRecord[] = [];
    const rejected: TagRejection[] = [];

    for (const sample of samples) {
      if (!Number.isFinite(sample.timestampMs)) {
        rejected.push({ name: sample.name, reason: "unparseable timestamp" });
        continue;
      }
      if (sample.timestampMs > receivedAt + this.maxFutureSkewMs) {
        rejected.push({ name: sample.name, reason: "timestamp too far in the future" });
        continue;
      }

      const previous = this.latest.get(sample.name);
      if (!previous && this.latest.size >= this.maxTags) {
        rejected.push({
          name: sample.name,
          reason: `tag limit of ${this.maxTags} reached`,
        });
        continue;
      }

      // Metadata is sticky: a scan that omits unit or description keeps what
      // an earlier scan supplied, so a source may send it once.
      const record: TagRecord = {
        name: sample.name,
        value: sample.value,
        quality: sample.quality ?? "good",
        timestamp: new Date(sample.timestampMs).toISOString(),
        receivedAt,
        source,
        unit: sample.unit ?? previous?.unit,
        description: sample.description ?? previous?.description,
        processArea: sample.processArea ?? previous?.processArea,
      };
      this.latest.set(sample.name, record);
      this.recordHistory(sample.name, sample.timestampMs, sample.value);
      accepted.push(record);
    }

    return { accepted, rejected };
  }

  private recordHistory(name: string, timestampMs: number, value: TagScalar): void {
    const numeric = numericValue(value);
    if (numeric === null) return;

    let ring = this.history.get(name);
    if (!ring) {
      ring = new HistoryRing(this.historyCapacity);
      this.history.set(name, ring);
    }

    const last = ring.lastTime();
    if (last === undefined) {
      ring.push(timestampMs, numeric);
      return;
    }
    const windowMs = this.historyCapacity * this.sampleIntervalMs;
    if (timestampMs < last - windowMs) {
      // The source clock restarted far in the past. Samples ordered by the old
      // clock would never be reached again, so the trend starts over.
      ring.clear();
      ring.push(timestampMs, numeric);
      return;
    }
    // A slightly older sample would break the ring's time order; the latest
    // value above still reflects it.
    if (timestampMs < last) return;
    if (
      ring.slotOf(timestampMs, this.sampleIntervalMs)
      === ring.slotOf(last, this.sampleIntervalMs)
    ) {
      // Faster than the sample interval: keep the newest sample in the current
      // slot so the ring always spans the full window.
      ring.replaceLast(timestampMs, numeric);
      return;
    }
    ring.push(timestampMs, numeric);
  }

  get(name: string): TagRecord | undefined {
    return this.latest.get(name);
  }

  list(): TagRecord[] {
    return [...this.latest.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  size(): number {
    return this.latest.size;
  }

  /**
   * Samples from the last `seconds`, measured back from the newest sample the
   * tag has, so a trend survives a difference between source and server
   * clocks. Returns undefined for an unknown tag and an empty series for a tag
   * that has only ever reported strings.
   */
  getHistory(name: string, seconds: number): TagHistory | undefined {
    const record = this.latest.get(name);
    if (!record) return undefined;
    const ring = this.history.get(name);
    const last = ring?.lastTime();
    if (!ring || last === undefined) {
      return { name, unit: record.unit, points: [] };
    }
    return { name, unit: record.unit, points: ring.since(last - seconds * 1000) };
  }

  stats(): { tags: number; tagsWithHistory: number; historyBytes: number } {
    return {
      tags: this.latest.size,
      tagsWithHistory: this.history.size,
      historyBytes: this.history.size * this.historyCapacity * 16,
    };
  }

  clear(): void {
    this.latest.clear();
    this.history.clear();
  }
}

function positiveIntegerFromEnv(name: string, fallback: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${name} must be an integer between 1 and ${max}`);
  }
  return parsed;
}

/** Process-wide store behind the tag routes. */
export const tagStore = new TagStore({
  maxTags: positiveIntegerFromEnv("TAG_STORE_MAX_TAGS", DEFAULT_MAX_TAGS, 20_000),
  historyCapacity: positiveIntegerFromEnv(
    "TAG_HISTORY_SAMPLES",
    DEFAULT_HISTORY_CAPACITY,
    86_400,
  ),
});
