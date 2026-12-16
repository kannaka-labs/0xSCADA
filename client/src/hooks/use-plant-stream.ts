/**
 * Live data for the plant operations screen.
 *
 * Values and alarms arrive over the `/ws/tags` stream; tag metadata (unit,
 * description, area) and the age of each value come from `GET /api/v2/tags`.
 * The hook keeps one mutable model and publishes a new revision at most once
 * per incoming frame, so a hundred-tag scan costs one render.
 *
 * Freshness is measured on the browser's monotonic clock from the moment a
 * value arrived, never by comparing a source timestamp with the viewer's wall
 * clock: a spectator whose PC clock is a minute off must not see a healthy
 * plant as dead, or a dead one as healthy.
 */

import { useEffect, useRef, useState } from "react";
import {
  apiFetch,
  buildWebSocketProtocols,
  useApiCredential,
} from "../lib/api-credential";
import { webSocketUrl } from "../lib/base-path";

export type PlantTagValue = number | boolean | string;

export interface PlantTag {
  name: string;
  value: PlantTagValue;
  quality: "good" | "bad" | "uncertain";
  /** Source time, ISO string. */
  timestamp: string;
  unit?: string;
  description?: string;
  processArea?: string;
  /** `performance.now()` when this value reached the browser, adjusted for age. */
  seenAt: number;
}

export type PlantAlarmSeverity = "critical" | "high" | "medium" | "low" | "info";

export interface PlantAlarm {
  id: string;
  name: string;
  severity: PlantAlarmSeverity;
  state: "active" | "acknowledged" | "cleared" | "shelved" | "suppressed";
  tagId?: string;
  processArea?: string;
  message?: string;
  /** Event time, milliseconds since the epoch. */
  timestamp: number;
  value?: number | string;
  limit?: number | string;
  acknowledgedBy?: string;
}

export type PlantConnection = "connecting" | "connected" | "disconnected";

/** Why the tag list could not be read, when it could not. */
export type PlantReadProblem = "unauthorized" | "unavailable" | null;

export interface PlantSnapshot {
  connection: PlantConnection;
  readProblem: PlantReadProblem;
  tags: ReadonlyMap<string, PlantTag>;
  alarms: ReadonlyMap<string, PlantAlarm>;
  /** `performance.now()` of the newest value, or null before any arrived. */
  lastDataAt: number | null;
  /** Increments whenever anything above changed. */
  revision: number;
}

/** A listener receives every live numeric sample, for trend lines. */
export type PlantSampleListener = (name: string, timestampMs: number, value: number) => void;

export interface UsePlantStreamReturn extends PlantSnapshot {
  /** Subscribe to live samples. Returns the unsubscribe function. */
  onSample: (listener: PlantSampleListener) => () => void;
}

const METADATA_REFRESH_MS = 60_000;
const METADATA_MIN_INTERVAL_MS = 5_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 10_000;

interface WireTag {
  tagName: string;
  value: PlantTagValue;
  quality?: PlantTag["quality"];
  timestamp: string;
}

function isWireTag(candidate: unknown): candidate is WireTag {
  if (!candidate || typeof candidate !== "object") return false;
  const tag = candidate as Record<string, unknown>;
  return typeof tag.tagName === "string" &&
    typeof tag.timestamp === "string" &&
    (typeof tag.value === "number" ||
      typeof tag.value === "boolean" ||
      typeof tag.value === "string");
}

function isWireAlarm(candidate: unknown): candidate is PlantAlarm {
  if (!candidate || typeof candidate !== "object") return false;
  const alarm = candidate as Record<string, unknown>;
  return typeof alarm.id === "string" &&
    typeof alarm.severity === "string" &&
    typeof alarm.state === "string";
}

export function numericSample(value: PlantTagValue): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value ? 1 : 0;
  return null;
}

export function usePlantStream(): UsePlantStreamReturn {
  const { apiKey } = useApiCredential();
  const tagsRef = useRef(new Map<string, PlantTag>());
  const alarmsRef = useRef(new Map<string, PlantAlarm>());
  const lastDataAtRef = useRef<number | null>(null);
  const listenersRef = useRef(new Set<PlantSampleListener>());
  const [state, setState] = useState<{
    connection: PlantConnection;
    readProblem: PlantReadProblem;
    revision: number;
  }>({ connection: "connecting", readProblem: null, revision: 0 });

  const onSampleRef = useRef((listener: PlantSampleListener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  });

  useEffect(() => {
    let disposed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectDelay = RECONNECT_MIN_MS;
    let lastMetadataAt = -Infinity;
    let metadataInFlight = false;
    let metadataWanted = false;

    const bump = (patch: Partial<{ connection: PlantConnection; readProblem: PlantReadProblem }> = {}) => {
      if (disposed) return;
      setState((previous) => ({ ...previous, ...patch, revision: previous.revision + 1 }));
    };

    const markData = (at: number) => {
      if (lastDataAtRef.current === null || at > lastDataAtRef.current) {
        lastDataAtRef.current = at;
      }
    };

    /** Apply one live value. Returns false when the tag was not known yet. */
    const applyLive = (wire: WireTag, now: number): boolean => {
      const previous = tagsRef.current.get(wire.tagName);
      tagsRef.current.set(wire.tagName, {
        name: wire.tagName,
        value: wire.value,
        quality: wire.quality ?? "good",
        timestamp: wire.timestamp,
        unit: previous?.unit,
        description: previous?.description,
        processArea: previous?.processArea,
        seenAt: now,
      });
      const sample = numericSample(wire.value);
      if (sample !== null) {
        const timestampMs = Date.parse(wire.timestamp);
        if (Number.isFinite(timestampMs)) {
          for (const listener of listenersRef.current) listener(wire.tagName, timestampMs, sample);
        }
      }
      return previous !== undefined;
    };

    const loadMetadata = async () => {
      if (disposed || metadataInFlight) {
        metadataWanted = true;
        return;
      }
      metadataInFlight = true;
      metadataWanted = false;
      lastMetadataAt = performance.now();
      try {
        const response = await apiFetch("/api/v2/tags", {
          headers: { accept: "application/json" },
        });
        if (disposed) return;
        if (response.status === 401 || response.status === 403) {
          bump({ readProblem: "unauthorized" });
          return;
        }
        if (!response.ok) {
          bump({ readProblem: "unavailable" });
          return;
        }
        const body = (await response.json()) as { tags?: unknown };
        if (disposed) return;
        const now = performance.now();
        for (const entry of Array.isArray(body.tags) ? body.tags : []) {
          if (!entry || typeof entry !== "object") continue;
          const tag = entry as Record<string, unknown>;
          if (typeof tag.name !== "string") continue;
          const value = tag.value;
          if (typeof value !== "number" && typeof value !== "boolean" && typeof value !== "string") {
            continue;
          }
          const ageMs = typeof tag.ageMs === "number" && tag.ageMs >= 0 ? tag.ageMs : 0;
          const seenAt = now - ageMs;
          const existing = tagsRef.current.get(tag.name);
          const metadata = {
            unit: typeof tag.unit === "string" ? tag.unit : existing?.unit,
            description:
              typeof tag.description === "string" ? tag.description : existing?.description,
            processArea:
              typeof tag.processArea === "string" ? tag.processArea : existing?.processArea,
          };
          if (existing && existing.seenAt >= seenAt) {
            // A live frame already delivered something at least as new.
            tagsRef.current.set(tag.name, { ...existing, ...metadata });
          } else {
            tagsRef.current.set(tag.name, {
              name: tag.name,
              value,
              quality:
                tag.quality === "bad" || tag.quality === "uncertain" ? tag.quality : "good",
              timestamp: typeof tag.timestamp === "string" ? tag.timestamp : "",
              ...metadata,
              seenAt,
            });
          }
          markData(seenAt);
        }
        bump({ readProblem: null });
      } catch {
        bump({ readProblem: "unavailable" });
      } finally {
        metadataInFlight = false;
        if (metadataWanted && !disposed) scheduleMetadata();
      }
    };

    let metadataTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleMetadata = () => {
      if (disposed || metadataTimer !== undefined) return;
      const wait = Math.max(0, lastMetadataAt + METADATA_MIN_INTERVAL_MS - performance.now());
      metadataTimer = setTimeout(() => {
        metadataTimer = undefined;
        void loadMetadata();
      }, wait);
    };

    const handleMessage = (raw: unknown) => {
      let data: { event?: unknown; payload?: unknown };
      try {
        data = JSON.parse(String(raw));
      } catch {
        return;
      }
      const now = performance.now();
      switch (data.event) {
        case "tag:batch": {
          if (!Array.isArray(data.payload)) return;
          let unknown = false;
          let applied = false;
          for (const entry of data.payload) {
            if (!isWireTag(entry)) continue;
            if (!applyLive(entry, now)) unknown = true;
            applied = true;
          }
          if (!applied) return;
          markData(now);
          // A tag never seen before has no unit or description yet.
          if (unknown) scheduleMetadata();
          bump();
          return;
        }
        case "tag:update": {
          if (!isWireTag(data.payload)) return;
          if (!applyLive(data.payload, now)) scheduleMetadata();
          markData(now);
          bump();
          return;
        }
        case "tag:snapshot": {
          // The snapshot carries values without their age, so it only fills
          // in tags the metadata read has not delivered yet, and never counts
          // as fresh data.
          if (!data.payload || typeof data.payload !== "object") return;
          for (const entry of Object.values(data.payload as Record<string, unknown>)) {
            if (!isWireTag(entry) || tagsRef.current.has(entry.tagName)) continue;
            tagsRef.current.set(entry.tagName, {
              name: entry.tagName,
              value: entry.value,
              quality: entry.quality ?? "good",
              timestamp: entry.timestamp,
              seenAt: -Infinity,
            });
          }
          bump();
          return;
        }
        case "alarm:snapshot": {
          const alarms = (data.payload as { alarms?: unknown } | undefined)?.alarms;
          if (!Array.isArray(alarms)) return;
          // The snapshot is the whole truth about open alarms: anything this
          // client still holds from before a disconnect and that is no longer
          // listed has cleared in the meantime.
          alarmsRef.current.clear();
          for (const alarm of alarms) {
            if (isWireAlarm(alarm) && alarm.state !== "cleared") {
              alarmsRef.current.set(alarm.id, alarm);
            }
          }
          bump();
          return;
        }
        case "alarm:update": {
          if (!isWireAlarm(data.payload)) return;
          if (data.payload.state === "cleared") alarmsRef.current.delete(data.payload.id);
          else alarmsRef.current.set(data.payload.id, data.payload);
          bump();
          return;
        }
        default:
          return;
      }
    };

    const connect = () => {
      if (disposed) return;
      bump({ connection: "connecting" });
      let protocols: string[] = [];
      try {
        protocols = buildWebSocketProtocols(apiKey);
      } catch {
        protocols = [];
      }
      const ws = new WebSocket(
        webSocketUrl("/ws/tags"),
        protocols.length > 0 ? protocols : undefined,
      );
      socket = ws;

      ws.onopen = () => {
        if (disposed || socket !== ws) return;
        reconnectDelay = RECONNECT_MIN_MS;
        bump({ connection: "connected" });
        void loadMetadata();
      };
      ws.onmessage = (message) => {
        if (disposed || socket !== ws) return;
        handleMessage(message.data);
      };
      ws.onclose = () => {
        if (disposed || socket !== ws) return;
        socket = null;
        bump({ connection: "disconnected" });
        reconnectTimer = setTimeout(connect, reconnectDelay);
        reconnectDelay = Math.min(RECONNECT_MAX_MS, reconnectDelay * 2);
      };
      ws.onerror = () => {
        // The close event that follows drives the reconnect.
      };
    };

    connect();
    void loadMetadata();
    const refresh = setInterval(() => void loadMetadata(), METADATA_REFRESH_MS);

    return () => {
      disposed = true;
      clearInterval(refresh);
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
      if (metadataTimer !== undefined) clearTimeout(metadataTimer);
      const closing = socket;
      socket = null;
      closing?.close(1000);
    };
  }, [apiKey]);

  return {
    connection: state.connection,
    readProblem: state.readProblem,
    revision: state.revision,
    tags: tagsRef.current,
    alarms: alarmsRef.current,
    lastDataAt: lastDataAtRef.current,
    onSample: onSampleRef.current,
  };
}

export default usePlantStream;
