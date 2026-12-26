/**
 * Quality union <-> isValidQuality gate.
 *
 * `isValidQuality` is the project's own validator for the shared `Quality`
 * union, and vendor adapters label fabricated reads with 'simulated' (#52), so
 * the validator must accept every label the union allows.
 *
 * Runtime-only: tsconfig excludes test files from `tsc --noEmit`. The expected
 * list below is deliberately hand-written and then compared against
 * QUALITY_VALUES: deriving it from the array would make the test tautological,
 * while comparing the two makes a new union member without a matching entry
 * here fail at runtime.
 */
import { describe, expect, it } from "vitest";
import { QUALITY_VALUES, isValidQuality } from "../types/core/common";

// The complete set of labels the shared Quality union must allow. The
// set-equality case below pins this list to QUALITY_VALUES: adding a label to
// the union without adding it here is a red test, not a silent behavior change.
const EXPECTED_QUALITIES = ["good", "bad", "uncertain", "simulated"] as const;

// Representative non-members: empty, unknown words, wrong case, near-misses
// and labels owned by other quality enums in the repo.
const NOT_QUALITIES = [
  "",
  "unknown",
  "GOOD",
  "Good",
  "simulate",
  "not-connected",
  "none",
  "0",
];

describe("Quality union matches isValidQuality", () => {
  for (const quality of EXPECTED_QUALITIES) {
    it(`isValidQuality('${quality}') is true`, () => {
      expect(isValidQuality(quality)).toBe(true);
    });
  }

  for (const value of NOT_QUALITIES) {
    it(`isValidQuality('${value}') is false`, () => {
      expect(isValidQuality(value)).toBe(false);
    });
  }

  it("Quality union contains exactly the expected labels", () => {
    expect([...QUALITY_VALUES].sort()).toEqual([...EXPECTED_QUALITIES].sort());
  });
});
