/** Original nominal-day MMS BINARY_TIME content decoder; no project imports. */
export type GooseBinaryTime =
  | { format: "time-of-day"; millisecondsSinceMidnight: number; timeOfDay: string }
  | { format: "dated"; millisecondsSinceMidnight: number; daysSince1984: number; isoTimestamp: string };

export type BinaryTimeDecodeResult =
  | { ok: true; value: GooseBinaryTime }
  | { ok: false; code: "INPUT_TYPE" | "LENGTH" | "MILLISECONDS_RANGE" };

const DAY_MS = 86_400_000;
const EPOCH_1984_MS = 441_763_200_000;

export function decodeBinaryTimeContent(content: Uint8Array): BinaryTimeDecodeResult {
  if (!(content instanceof Uint8Array)) return { ok: false, code: "INPUT_TYPE" };
  if (content.length !== 4 && content.length !== 6) return { ok: false, code: "LENGTH" };
  // Arithmetic avoids signed 32-bit bitwise coercion for malformed high values.
  const ms = content[0] * 16_777_216 + content[1] * 65_536 + content[2] * 256 + content[3];
  // Proposed nominal-day contract: do not silently roll an invalid time into tomorrow.
  if (ms >= DAY_MS) return { ok: false, code: "MILLISECONDS_RANGE" };
  if (content.length === 4) {
    const h = Math.floor(ms / 3_600_000);
    const m = Math.floor(ms / 60_000) % 60;
    const s = Math.floor(ms / 1000) % 60;
    const pad = (n: number, width: number) => String(n).padStart(width, "0");
    const timeOfDay = `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}.${pad(ms % 1000, 3)}`;
    return { ok: true, value: { format: "time-of-day", millisecondsSinceMidnight: ms, timeOfDay } };
  }
  const daysSince1984 = content[4] * 256 + content[5];
  const isoTimestamp = new Date(EPOCH_1984_MS + daysSince1984 * DAY_MS + ms).toISOString();
  return { ok: true, value: { format: "dated", millisecondsSinceMidnight: ms, daysSince1984, isoTimestamp } };
}
