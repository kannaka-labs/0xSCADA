/** Original primitive BER BOOLEAN_ARRAY content decoder; no project imports. */
export type BooleanArrayDecodeResult =
  | { ok: true; value: boolean[] }
  | { ok: false; code: "INPUT_TYPE" | "MISSING_PREFIX" | "UNUSED_RANGE" | "EMPTY_UNUSED" };

export function decodeBooleanArrayContent(content: Uint8Array): BooleanArrayDecodeResult {
  if (!(content instanceof Uint8Array)) return { ok: false, code: "INPUT_TYPE" };
  if (content.length === 0) return { ok: false, code: "MISSING_PREFIX" };
  const unused = content[0];
  if (unused > 7) return { ok: false, code: "UNUSED_RANGE" };
  if (content.length === 1 && unused !== 0) return { ok: false, code: "EMPTY_UNUSED" };

  const count = (content.length - 1) * 8 - unused;
  const value: boolean[] = [];
  for (let i = 0; i < count; i++) {
    const octet = content[1 + Math.floor(i / 8)];
    value.push(((octet >>> (7 - (i % 8))) & 1) !== 0);
  }
  return { ok: true, value };
}
