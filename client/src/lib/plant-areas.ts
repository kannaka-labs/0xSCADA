/**
 * Process-area grouping for the plant operations screen.
 *
 * The screen is built from whatever tags arrive, so it cannot know a plant's
 * tag list. A tag is placed in an area by, in order:
 *
 *   1. its `processArea` metadata, when the source supplied one;
 *   2. the thousands digit of the loop number in its name, by the common
 *      numbering convention (`FT-3250` is loop 3250, area 3);
 *   3. otherwise the catch-all "Other" area.
 */

export interface PlantArea {
  /** Stable key used for grouping and React keys. */
  key: string;
  /** Operator-facing name. */
  label: string;
  /** Position on the overview; lower is earlier. */
  order: number;
}

const OTHER_AREA: PlantArea = { key: "other", label: "Other", order: 1000 };

/** Areas with a fixed position on the overview, in process order. */
const KNOWN_AREAS: readonly (PlantArea & { aliases: readonly string[] })[] = [
  { key: "receiving", label: "Receiving", order: 0, aliases: ["receiving", "recv"] },
  { key: "prep", label: "Prep", order: 1, aliases: ["prep", "preparation"] },
  {
    key: "extraction",
    label: "Extraction / DT",
    order: 2,
    aliases: ["extraction", "extraction/dt", "extraction / dt", "dt"],
  },
  { key: "refinery", label: "Refinery", order: 3, aliases: ["refinery", "refining"] },
  { key: "utilities", label: "Utilities", order: 4, aliases: ["utilities", "utility"] },
  { key: "meal", label: "Meal", order: 5, aliases: ["meal"] },
];

/** Thousands digit of the loop number to area key. */
const AREA_BY_LOOP_THOUSANDS: Readonly<Record<string, string>> = {
  "1": "prep",
  "2": "extraction",
  "3": "refinery",
  "4": "utilities",
  "5": "meal",
};

function knownArea(key: string): PlantArea {
  const area = KNOWN_AREAS.find((candidate) => candidate.key === key);
  return area ? { key: area.key, label: area.label, order: area.order } : OTHER_AREA;
}

/** The first run of four or more digits in a tag name, for example `3250`. */
export function loopNumber(tagName: string): string | null {
  return /\d{4,}/u.exec(tagName)?.[0] ?? null;
}

export function areaFor(tagName: string, processArea?: string | null): PlantArea {
  const declared = processArea?.trim();
  if (declared) {
    const normalized = declared.toLowerCase();
    const known = KNOWN_AREAS.find((area) => area.aliases.includes(normalized));
    if (known) return { key: known.key, label: known.label, order: known.order };
    // An area this screen has no fixed slot for still gets its own panel,
    // after the known ones.
    return { key: `declared:${normalized}`, label: declared, order: 100 };
  }

  const loop = loopNumber(tagName);
  const byNumber = loop ? AREA_BY_LOOP_THOUSANDS[loop[0]] : undefined;
  return byNumber ? knownArea(byNumber) : OTHER_AREA;
}

export function compareAreas(a: PlantArea, b: PlantArea): number {
  return a.order - b.order || a.label.localeCompare(b.label);
}

/**
 * A motor run state: an `M-1101` style tag carrying a boolean, or 0 and 1.
 * Other booleans are plain discrete states.
 */
export function isMotorTag(tagName: string, value: unknown): boolean {
  if (!/^M[A-Z]?-?\d/u.test(tagName)) return false;
  return typeof value === "boolean" || value === 0 || value === 1;
}

/**
 * Operator name from the `?operator=` query. It is display text and an audit
 * label, never an identity: anything that is not plain name characters is
 * discarded so the server-side validation and the screen agree on what a
 * name is.
 */
export function operatorFromQuery(search: string): string | null {
  const raw = new URLSearchParams(search).get("operator")?.trim() ?? "";
  if (raw.length === 0 || raw.length > 40) return null;
  return /^[\p{L}\p{N}][\p{L}\p{N} ._'-]*$/u.test(raw) ? raw : null;
}
