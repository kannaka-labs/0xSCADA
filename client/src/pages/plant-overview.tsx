/**
 * Plant operations screen.
 *
 * An operator overview built from whatever tags the plant pushes to
 * `POST /api/v2/tags/ingest`: one panel per process area with analog values
 * and motor states, an alarm banner and list with acknowledge, and a trend
 * for the selected tag. Nothing here knows a particular plant's tag list;
 * grouping follows `lib/plant-areas.ts`.
 *
 * Query parameters, all optional:
 *   operator  name recorded with an acknowledge and shown in the header
 *   title     heading text (default "Plant Overview")
 *   tag       tag to trend on load
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ApiCredentialControl from "../components/ApiCredentialControl";
import {
  numericSample,
  usePlantStream,
  type PlantAlarm,
  type PlantAlarmSeverity,
  type PlantTag,
  type PlantSampleListener,
} from "../hooks/use-plant-stream";
import { apiFetch } from "../lib/api-credential";
import {
  areaFor,
  compareAreas,
  isMotorTag,
  operatorFromQuery,
  loopNumber,
  type PlantArea,
} from "../lib/plant-areas";
import "./plant-overview.css";

/** A value older than this is drawn as stale; with none newer, the plant is silent. */
export const STALE_AFTER_MS = 10_000;

const TREND_RANGES = [
  { seconds: 300, label: "5 min" },
  { seconds: 600, label: "10 min" },
  { seconds: 1800, label: "30 min" },
] as const;

const SEVERITY_RANK: Record<PlantAlarmSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

const PRIORITY_NUMBER: Record<PlantAlarmSeverity, string> = {
  critical: "1",
  high: "2",
  medium: "3",
  low: "4",
  info: "i",
};

function severityOf(alarm: PlantAlarm): PlantAlarmSeverity {
  return alarm.severity in SEVERITY_RANK ? alarm.severity : "info";
}

// ── Formatting ─────────────────────────────────────────────────────────────

export function formatNumber(value: number): string {
  const magnitude = Math.abs(value);
  if (magnitude >= 10_000) return value.toFixed(0);
  if (magnitude >= 100) return value.toFixed(1);
  return value.toFixed(2);
}

function formatValue(tag: PlantTag): string {
  if (typeof tag.value === "number") return formatNumber(tag.value);
  if (typeof tag.value === "boolean") return tag.value ? "ON" : "OFF";
  return tag.value;
}

function formatClock(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) return "--:--:--";
  const date = new Date(timestampMs);
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function formatAge(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 120) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 120) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h`;
}

// ── Model ──────────────────────────────────────────────────────────────────

interface AreaGroup {
  area: PlantArea;
  analogs: PlantTag[];
  states: PlantTag[];
  alarmCount: number;
  /** Most urgent open alarm in the area; alarms arrive already sorted. */
  worstAlarm: PlantAlarm | undefined;
}

function isStateTag(tag: PlantTag): boolean {
  return typeof tag.value === "boolean" || isMotorTag(tag.name, tag.value);
}

function stateIsOn(tag: PlantTag): boolean {
  return tag.value === true || tag.value === 1;
}

/**
 * Loop-number order, so a panel reads in process order (feed, reactor,
 * product) instead of grouping every flow before every temperature.
 */
function byLoop(a: PlantTag, b: PlantTag): number {
  const loopA = Number(loopNumber(a.name) ?? Number.MAX_SAFE_INTEGER);
  const loopB = Number(loopNumber(b.name) ?? Number.MAX_SAFE_INTEGER);
  return loopA - loopB || a.name.localeCompare(b.name, undefined, { numeric: true });
}

function compareAlarms(a: PlantAlarm, b: PlantAlarm): number {
  const unackedA = a.state === "active" ? 0 : 1;
  const unackedB = b.state === "active" ? 0 : 1;
  return (
    unackedA - unackedB ||
    SEVERITY_RANK[severityOf(a)] - SEVERITY_RANK[severityOf(b)] ||
    b.timestamp - a.timestamp ||
    a.id.localeCompare(b.id)
  );
}

function useMonotonicNow(intervalMs: number): number {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(performance.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

// ── Small parts ────────────────────────────────────────────────────────────

const PriorityMark: React.FC<{ severity: PlantAlarmSeverity; unacked: boolean }> = ({
  severity,
  unacked,
}) => (
  <span
    className="pl-pri"
    data-severity={severity}
    data-unacked={unacked ? "true" : "false"}
    title={`Priority ${PRIORITY_NUMBER[severity]} (${severity})${unacked ? ", unacknowledged" : ""}`}
  >
    {PRIORITY_NUMBER[severity]}
  </span>
);

interface TagRowProps {
  tag: PlantTag;
  stale: boolean;
  alarm: PlantAlarm | undefined;
  selected: boolean;
  onSelect: (name: string) => void;
}

const AnalogRow: React.FC<TagRowProps> = ({ tag, stale, alarm, selected, onSelect }) => (
  <button
    type="button"
    className="pl-row"
    data-tag={tag.name}
    aria-pressed={selected}
    onClick={() => onSelect(tag.name)}
    title={tag.description ? `${tag.name}: ${tag.description}` : tag.name}
  >
    {alarm ? (
      <PriorityMark severity={severityOf(alarm)} unacked={alarm.state === "active"} />
    ) : (
      <span />
    )}
    <span className="pl-tag">{tag.name}</span>
    <span className="pl-desc">{tag.description ?? ""}</span>
    <span
      className="pl-value"
      data-stale={stale ? "true" : "false"}
      data-quality={tag.quality}
      data-severity={alarm && !stale ? severityOf(alarm) : undefined}
    >
      {formatValue(tag)}
      {tag.quality !== "good" ? " ?" : ""}
    </span>
    <span className="pl-unit">{tag.unit ?? ""}</span>
  </button>
);

const StateChip: React.FC<TagRowProps> = ({ tag, stale, alarm, selected, onSelect }) => {
  const on = stateIsOn(tag);
  const motor = isMotorTag(tag.name, tag.value);
  const stateText = motor ? (on ? "RUN" : "STOP") : on ? "ON" : "OFF";
  return (
    <button
      type="button"
      className="pl-chip"
      data-tag={tag.name}
      aria-pressed={selected}
      data-on={on && !stale ? "true" : "false"}
      data-stale={stale ? "true" : "false"}
      data-quality={tag.quality}
      data-severity={alarm ? severityOf(alarm) : undefined}
      onClick={() => onSelect(tag.name)}
      title={tag.description ? `${tag.name}: ${tag.description}` : tag.name}
    >
      <span className="pl-chip-lamp" />
      <span>{tag.name}</span>
      <span className="pl-chip-state">
        {stateText}
        {tag.quality !== "good" ? " ?" : ""}
      </span>
    </button>
  );
};

// ── Trend ──────────────────────────────────────────────────────────────────

type TrendPoint = [number, number];

interface TrendPanelProps {
  tag: PlantTag | undefined;
  alarm: PlantAlarm | undefined;
  connected: boolean;
  onSample: (listener: PlantSampleListener) => () => void;
}

const CHART_MARGIN = { left: 44, right: 8, top: 8, bottom: 18 };

/** Size of an element's content box, so the chart is drawn at 1:1. */
function useElementSize(
  ref: React.RefObject<HTMLElement>,
): { width: number; height: number } {
  const [size, setSize] = useState({ width: 376, height: 176 });
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (!box) return;
      const next = {
        width: Math.max(200, Math.floor(box.width)),
        height: Math.max(80, Math.floor(box.height)),
      };
      setSize((previous) =>
        previous.width === next.width && previous.height === next.height ? previous : next,
      );
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return size;
}

const TrendPanel: React.FC<TrendPanelProps> = ({ tag, alarm, connected, onSample }) => {
  const [seconds, setSeconds] = useState<number>(600);
  const [points, setPoints] = useState<TrendPoint[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const name = tag?.name;
  const chartRef = useRef<HTMLDivElement>(null);
  const size = useElementSize(chartRef);
  const CHART = useMemo(() => ({ ...CHART_MARGIN, ...size }), [size]);

  // Load the stored history whenever the tag, the range or the connection
  // changes; a reconnect may have skipped samples.
  useEffect(() => {
    if (!name) {
      setPoints([]);
      return;
    }
    let cancelled = false;
    setProblem(null);
    apiFetch(`/api/v2/tags/${encodeURIComponent(name)}/history?seconds=${seconds}`, {
      headers: { accept: "application/json" },
    })
      .then(async (response) => {
        if (cancelled) return;
        if (!response.ok) {
          setPoints([]);
          setProblem(
            response.status === 401 || response.status === 403
              ? "Trend history needs read access"
              : "No history for this tag yet",
          );
          return;
        }
        const body = (await response.json()) as { points?: unknown };
        if (cancelled) return;
        const loaded: TrendPoint[] = [];
        for (const point of Array.isArray(body.points) ? body.points : []) {
          if (
            Array.isArray(point) &&
            typeof point[0] === "number" &&
            typeof point[1] === "number"
          ) {
            loaded.push([point[0], point[1]]);
          }
        }
        setPoints(loaded);
      })
      .catch(() => {
        if (!cancelled) setProblem("Trend history could not be loaded");
      });
    return () => {
      cancelled = true;
    };
  }, [name, seconds, connected]);

  // Extend the series with live samples so the trend moves without polling.
  useEffect(() => {
    if (!name) return undefined;
    return onSample((sampleName, timestampMs, value) => {
      if (sampleName !== name) return;
      setPoints((previous) => {
        const last = previous[previous.length - 1];
        if (last && timestampMs - last[0] < 900) return previous;
        const cutoff = timestampMs - seconds * 1000;
        const next = previous.filter((point) => point[0] >= cutoff);
        next.push([timestampMs, value]);
        return next;
      });
    });
  }, [name, seconds, onSample]);

  const chart = useMemo(() => {
    if (points.length === 0) return null;
    const end = points[points.length - 1][0];
    const start = end - seconds * 1000;
    const visible = points.filter((point) => point[0] >= start);
    if (visible.length === 0) return null;

    let low = Infinity;
    let high = -Infinity;
    for (const [, value] of visible) {
      if (value < low) low = value;
      if (value > high) high = value;
    }
    const limit = typeof alarm?.limit === "number" ? alarm.limit : null;
    if (limit !== null) {
      low = Math.min(low, limit);
      high = Math.max(high, limit);
    }
    // A flat series still needs a visible band around it.
    const span = high - low || Math.max(Math.abs(high) * 0.1, 1);
    low -= span * 0.1;
    high += span * 0.1;

    const plotWidth = CHART.width - CHART.left - CHART.right;
    const plotHeight = CHART.height - CHART.top - CHART.bottom;
    const x = (time: number) => CHART.left + ((time - start) / (end - start || 1)) * plotWidth;
    const y = (value: number) => CHART.top + (1 - (value - low) / (high - low)) * plotHeight;

    const path = visible
      .map(([time, value], index) => `${index === 0 ? "M" : "L"}${x(time).toFixed(1)},${y(value).toFixed(1)}`)
      .join("");
    const grid = [0, 0.5, 1].map((fraction) => {
      const value = low + (high - low) * fraction;
      return { value, y: y(value) };
    });
    const last = visible[visible.length - 1];
    return {
      path,
      grid,
      lastX: x(last[0]),
      lastY: y(last[1]),
      limitY: limit !== null ? y(limit) : null,
      endClock: formatClock(end),
    };
  }, [points, seconds, alarm?.limit, CHART]);

  const rangeLabel = TREND_RANGES.find((range) => range.seconds === seconds)?.label ?? "";

  return (
    <section className="pl-panel" aria-label="Trend">
      <div className="pl-panel-head">
        Trend
        <div className="pl-range">
          {TREND_RANGES.map((range) => (
            <button
              key={range.seconds}
              type="button"
              aria-pressed={range.seconds === seconds}
              onClick={() => setSeconds(range.seconds)}
            >
              {range.label}
            </button>
          ))}
        </div>
      </div>
      {tag ? (
        <div className="pl-trend-head">
          <span className="pl-tag">{tag.name}</span>
          <span className="pl-desc">{tag.description ?? ""}</span>
          <span className="pl-trend-now">
            {formatValue(tag)} <span className="pl-unit">{tag.unit ?? ""}</span>
          </span>
        </div>
      ) : null}
      <div className="pl-trend-chart" ref={chartRef}>
        {!tag ? (
          <div className="pl-empty">Select a value to trend it.</div>
        ) : chart ? (
              <svg
                width={CHART.width}
                height={CHART.height}
                viewBox={`0 0 ${CHART.width} ${CHART.height}`}
                role="img"
                aria-label={`${tag.name} over the last ${rangeLabel}`}
              >
                {chart.grid.map((line) => (
                  <g key={line.y}>
                    <line
                      className="pl-trend-grid"
                      x1={CHART.left}
                      x2={CHART.width - CHART.right}
                      y1={line.y}
                      y2={line.y}
                    />
                    <text className="pl-trend-axis" x={CHART.left - 4} y={line.y + 3} textAnchor="end">
                      {formatNumber(line.value)}
                    </text>
                  </g>
                ))}
                {chart.limitY !== null && alarm ? (
                  <line
                    className="pl-trend-limit"
                    data-severity={severityOf(alarm)}
                    x1={CHART.left}
                    x2={CHART.width - CHART.right}
                    y1={chart.limitY}
                    y2={chart.limitY}
                  />
                ) : null}
                <path className="pl-trend-line" d={chart.path} />
                <circle className="pl-trend-dot" cx={chart.lastX} cy={chart.lastY} r={2.5} />
                <text className="pl-trend-axis" x={CHART.left} y={CHART.height - 4}>
                  -{rangeLabel}
                </text>
                <text
                  className="pl-trend-axis"
                  x={CHART.width - CHART.right}
                  y={CHART.height - 4}
                  textAnchor="end"
                >
                  {chart.endClock}
                </text>
              </svg>
            ) : (
              <div className="pl-empty">
                {problem ??
                  (numericSample(tag.value) === null
                    ? "Text values have no trend."
                    : "No history for this tag yet")}
              </div>
            )}
      </div>
    </section>
  );
};

// ── Screen ─────────────────────────────────────────────────────────────────

type AckOutcome = "pending" | "denied" | "failed";

const PlantOverview: React.FC = () => {
  const stream = usePlantStream();
  const now = useMonotonicNow(1000);
  const query = useMemo(
    () => new URLSearchParams(typeof window === "undefined" ? "" : window.location.search),
    [],
  );
  const operator = useMemo(() => operatorFromQuery(query.toString()), [query]);
  const title = useMemo(() => {
    const raw = query.get("title")?.trim() ?? "";
    return raw.length > 0 && raw.length <= 48 ? raw : "Plant Overview";
  }, [query]);
  const [selected, setSelected] = useState<string | null>(() => query.get("tag"));
  const [showKey, setShowKey] = useState(false);
  const [ackOutcome, setAckOutcome] = useState<Record<string, AckOutcome>>({});
  const mounted = useRef(true);
  useEffect(() => () => {
    mounted.current = false;
  }, []);

  const { tags, alarms, revision, lastDataAt, connection, readProblem } = stream;

  const model = useMemo(() => {
    const alarmList = [...alarms.values()].sort(compareAlarms);

    // The most urgent open alarm per tag decides how its value is drawn.
    const alarmByTag = new Map<string, PlantAlarm>();
    for (const alarm of [...alarmList].reverse()) {
      if (alarm.tagId) alarmByTag.set(alarm.tagId, alarm);
    }

    const groups = new Map<string, AreaGroup>();
    const groupFor = (area: PlantArea): AreaGroup => {
      let group = groups.get(area.key);
      if (!group) {
        group = { area, analogs: [], states: [], alarmCount: 0, worstAlarm: undefined };
        groups.set(area.key, group);
      }
      return group;
    };
    for (const tag of tags.values()) {
      const group = groupFor(areaFor(tag.name, tag.processArea));
      if (isStateTag(tag)) group.states.push(tag);
      else group.analogs.push(tag);
    }
    for (const alarm of alarmList) {
      const tag = alarm.tagId ? tags.get(alarm.tagId) : undefined;
      const area = areaFor(alarm.tagId ?? alarm.id, alarm.processArea ?? tag?.processArea);
      const group = groups.get(area.key);
      if (!group) continue;
      group.alarmCount++;
      group.worstAlarm ??= alarm;
    }
    const areaGroups = [...groups.values()].sort((a, b) => compareAreas(a.area, b.area));
    for (const group of areaGroups) {
      group.analogs.sort(byLoop);
      group.states.sort(byLoop);
    }
    return { alarmList, alarmByTag, areaGroups };
    // `tags` and `alarms` are mutable maps that keep their identity;
    // `revision` is the dependency that actually changes.
  }, [tags, alarms, revision]);

  // Trend something as soon as there is something to trend. A tag named in
  // the query is left alone even before its first value arrives.
  const firstAnalog = model.areaGroups.find((group) => group.analogs.length > 0)?.analogs[0];
  useEffect(() => {
    if (selected === null && firstAnalog) setSelected(firstAnalog.name);
  }, [selected, firstAnalog]);

  const dataAgeMs = lastDataAt === null ? null : Math.max(0, now - lastDataAt);
  const plantSilent = dataAgeMs === null || dataAgeMs > STALE_AFTER_MS;
  const isStale = (tag: PlantTag) => now - tag.seenAt > STALE_AFTER_MS;

  const unacked = model.alarmList.filter((alarm) => alarm.state === "active");
  const topAlarm = unacked[0] ?? model.alarmList[0];

  const acknowledge = useCallback(
    async (alarm: PlantAlarm) => {
      setAckOutcome((previous) => ({ ...previous, [alarm.id]: "pending" }));
      let outcome: AckOutcome | null = null;
      try {
        const response = await apiFetch(
          `/api/v2/plant/alarms/${encodeURIComponent(alarm.id)}/acknowledge`,
          {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify(operator ? { operator } : {}),
          },
        );
        if (response.status === 401 || response.status === 403) outcome = "denied";
        else if (!response.ok) outcome = "failed";
      } catch {
        outcome = "failed";
      }
      if (!mounted.current) return;
      setAckOutcome((previous) => {
        const next = { ...previous };
        if (outcome) next[alarm.id] = outcome;
        else delete next[alarm.id];
        return next;
      });
    },
    [operator],
  );

  // Choosing an alarm trends its tag and brings the tag's row into view: an
  // area panel scrolls, so the value in alarm may be below the fold.
  const areasRef = useRef<HTMLDivElement | null>(null);
  const showTag = useCallback((name: string) => {
    setSelected(name);
    const candidates = areasRef.current?.querySelectorAll<HTMLElement>("[data-tag]") ?? [];
    for (const element of Array.from(candidates)) {
      if (element.dataset.tag === name) {
        element.scrollIntoView({ block: "nearest" });
        break;
      }
    }
  }, []);

  const ackNote = Object.values(ackOutcome).includes("denied")
    ? "Acknowledge was refused: this session has no operator key."
    : Object.values(ackOutcome).includes("failed")
      ? "Acknowledge did not reach the server. Try again."
      : null;

  // ── Banner ───────────────────────────────────────────────────────────────

  let banner: React.ReactNode;
  if (readProblem === "unauthorized" && tags.size === 0) {
    banner = (
      <div className="pl-banner" data-kind="nodata" role="alert">
        <span className="pl-banner-text">
          READ ACCESS REFUSED: this screen needs a session API key or public read access
        </span>
      </div>
    );
  } else if (plantSilent) {
    banner = (
      <div className="pl-banner" data-kind="nodata" role="alert">
        <span className="pl-banner-text">
          NO DATA FROM THE PLANT
          {dataAgeMs === null
            ? ": no values have been received"
            : `: last value ${formatAge(dataAgeMs)} ago, figures shown are stale`}
        </span>
        <span className="pl-banner-counts">
          <span>Open alarms {model.alarmList.length}</span>
        </span>
      </div>
    );
  } else if (topAlarm) {
    banner = (
      <div className="pl-banner" data-kind="alarm" role="status">
        <PriorityMark severity={severityOf(topAlarm)} unacked={topAlarm.state === "active"} />
        <span>{formatClock(topAlarm.timestamp)}</span>
        <span className="pl-banner-text">
          {topAlarm.tagId ?? topAlarm.name}
          {topAlarm.message ? ` — ${topAlarm.message}` : ""}
        </span>
        <span className="pl-banner-counts">
          <span>Unacknowledged {unacked.length}</span>
          <span>Open {model.alarmList.length}</span>
        </span>
      </div>
    );
  } else {
    banner = (
      <div className="pl-banner" data-kind="quiet" role="status">
        <span className="pl-banner-text">No open alarms</span>
      </div>
    );
  }

  const linkText =
    connection === "connected"
      ? "LINK OK"
      : connection === "connecting"
        ? "CONNECTING"
        : "DISCONNECTED";

  const selectedTag = selected ? tags.get(selected) : undefined;

  return (
    <div className="pl-root" data-testid="plant-overview">
      <div>
        <header className="pl-header">
          <h1 className="pl-title">{title}</h1>
          <span className="pl-header-item">
            Operator <strong>{operator ?? "not set"}</strong>
          </span>
          <span className="pl-spacer" />
          <span className="pl-header-item">
            Tags <strong>{tags.size}</strong>
          </span>
          <span className="pl-header-item">
            Data age <strong>{dataAgeMs === null ? "none" : formatAge(dataAgeMs)}</strong>
          </span>
          <span className="pl-link" data-state={connection} role="status">
            <span className="pl-link-dot" />
            {linkText}
          </span>
          <button
            type="button"
            className="pl-key-button"
            aria-expanded={showKey}
            onClick={() => setShowKey((open) => !open)}
          >
            Key
          </button>
        </header>
        {showKey ? (
          <div className="pl-key-row">
            <ApiCredentialControl />
          </div>
        ) : null}
      </div>

      {banner}

      <main className="pl-main">
        <div className="pl-areas" ref={areasRef}>
          {model.areaGroups.length === 0 ? (
            <div className="pl-empty pl-empty-plant">
              <strong>NO DATA FROM THE PLANT</strong>
              <span>
                {connection === "connected"
                  ? "Connected to the SCADA server. Waiting for the plant to send values."
                  : "Not connected to the SCADA server."}
              </span>
            </div>
          ) : (
            model.areaGroups.map((group) => (
              <section className="pl-panel" key={group.area.key} aria-label={group.area.label}>
                <div className="pl-panel-head">
                  {group.worstAlarm ? (
                    <PriorityMark
                      severity={severityOf(group.worstAlarm)}
                      unacked={group.worstAlarm.state === "active"}
                    />
                  ) : null}
                  {group.area.label}
                  <small>
                    {group.alarmCount > 0
                      ? `${group.alarmCount} alarm${group.alarmCount === 1 ? "" : "s"}`
                      : `${group.analogs.length + group.states.length} tags`}
                  </small>
                </div>
                <div className="pl-panel-body">
                  {group.analogs.map((tag) => (
                    <AnalogRow
                      key={tag.name}
                      tag={tag}
                      stale={isStale(tag)}
                      alarm={model.alarmByTag.get(tag.name)}
                      selected={tag.name === selected}
                      onSelect={setSelected}
                    />
                  ))}
                </div>
                {group.states.length > 0 ? (
                  <div className="pl-states">
                    {group.states.map((tag) => (
                      <StateChip
                        key={tag.name}
                        tag={tag}
                        stale={isStale(tag)}
                        alarm={model.alarmByTag.get(tag.name)}
                        selected={tag.name === selected}
                        onSelect={setSelected}
                      />
                    ))}
                  </div>
                ) : null}
              </section>
            ))
          )}
        </div>

        <div className="pl-side">
          <section className="pl-panel" aria-label="Alarms">
            <div className="pl-panel-head">
              Alarms
              <small>
                {unacked.length} unacknowledged, {model.alarmList.length} open
              </small>
            </div>
            <div className="pl-panel-body">
              {model.alarmList.length === 0 ? (
                <div className="pl-empty">No open alarms.</div>
              ) : (
                model.alarmList.map((alarm) => (
                  <div className="pl-alarm" key={alarm.id} data-state={alarm.state}>
                    <PriorityMark severity={severityOf(alarm)} unacked={alarm.state === "active"} />
                    <span>{formatClock(alarm.timestamp)}</span>
                    <button
                      type="button"
                      className="pl-alarm-text"
                      disabled={!alarm.tagId || !tags.has(alarm.tagId)}
                      onClick={() => alarm.tagId && showTag(alarm.tagId)}
                      title={alarm.message}
                    >
                      <span className="pl-alarm-name">
                        {alarm.tagId ?? alarm.id}
                        {alarm.name && alarm.name !== alarm.tagId ? ` ${alarm.name}` : ""}
                      </span>
                      <span className="pl-alarm-message">{alarm.message ?? ""}</span>
                    </button>
                    {alarm.state === "active" ? (
                      <button
                        type="button"
                        className="pl-ack"
                        disabled={ackOutcome[alarm.id] === "pending"}
                        onClick={() => void acknowledge(alarm)}
                      >
                        ACK
                      </button>
                    ) : (
                      <span className="pl-alarm-state" title={alarm.acknowledgedBy}>
                        {alarm.state === "acknowledged"
                          ? `ACK ${alarm.acknowledgedBy ?? ""}`
                          : alarm.state.toUpperCase()}
                      </span>
                    )}
                  </div>
                ))
              )}
            </div>
            {ackNote ? (
              <div className="pl-note" role="alert">
                {ackNote}
              </div>
            ) : null}
          </section>

          <TrendPanel
            tag={selectedTag}
            alarm={selected ? model.alarmByTag.get(selected) : undefined}
            connected={connection === "connected"}
            onSample={stream.onSample}
          />
        </div>
      </main>
    </div>
  );
};

export default PlantOverview;
