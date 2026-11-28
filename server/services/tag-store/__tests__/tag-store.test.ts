import { describe, expect, it } from "vitest";

import { TagStore, type TagSample } from "../index";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");

function sample(name: string, value: TagSample["value"], offsetMs: number, extra: Partial<TagSample> = {}): TagSample {
  return { name, value, timestampMs: T0 + offsetMs, ...extra };
}

function storeAt(options: ConstructorParameters<typeof TagStore>[0] = {}) {
  let now = T0;
  const store = new TagStore({ now: () => now, ...options });
  return {
    store,
    setNow(offsetMs: number) {
      now = T0 + offsetMs;
    },
  };
}

describe("TagStore latest values", () => {
  it("keeps the newest value per tag and defaults quality to good", () => {
    const { store } = storeAt();
    store.ingest("sim", [sample("FT-3250", 60, 0), sample("FT-3250", 61.5, 1000)]);

    expect(store.size()).toBe(1);
    expect(store.get("FT-3250")).toMatchObject({
      name: "FT-3250",
      value: 61.5,
      quality: "good",
      source: "sim",
      timestamp: new Date(T0 + 1000).toISOString(),
    });
  });

  it("keeps unit, description and area when a later scan omits them", () => {
    const { store } = storeAt();
    store.ingest("sim", [
      sample("FT-3250", 60, 0, {
        unit: "gpm",
        description: "RBD Oil to Storage Flow",
        processArea: "Refinery",
      }),
    ]);
    store.ingest("sim", [sample("FT-3250", 62, 1000)]);

    expect(store.get("FT-3250")).toMatchObject({
      value: 62,
      unit: "gpm",
      description: "RBD Oil to Storage Flow",
      processArea: "Refinery",
    });
  });

  it("lists tags sorted by name", () => {
    const { store } = storeAt();
    store.ingest("sim", [sample("TT-2140", 1, 0), sample("FT-1010", 2, 0), sample("M-1101", true, 0)]);
    expect(store.list().map((tag) => tag.name)).toEqual(["FT-1010", "M-1101", "TT-2140"]);
  });

  it("rejects a new tag beyond the limit but keeps updating known ones", () => {
    const { store } = storeAt({ maxTags: 2 });
    const outcome = store.ingest("sim", [
      sample("A-1", 1, 0),
      sample("A-2", 2, 0),
      sample("A-3", 3, 0),
      sample("A-1", 9, 1000),
    ]);

    expect(outcome.accepted.map((tag) => tag.name)).toEqual(["A-1", "A-2", "A-1"]);
    expect(outcome.rejected).toEqual([{ name: "A-3", reason: "tag limit of 2 reached" }]);
    expect(store.size()).toBe(2);
    expect(store.get("A-1")?.value).toBe(9);
  });

  it("rejects a timestamp too far ahead of the server clock, one tag at a time", () => {
    const { store } = storeAt({ maxFutureSkewMs: 60_000 });
    const outcome = store.ingest("sim", [
      sample("A-1", 1, 30_000),
      sample("A-2", 2, 61_000),
      sample("A-3", 3, Number.NaN),
    ]);

    expect(outcome.accepted.map((tag) => tag.name)).toEqual(["A-1"]);
    expect(outcome.rejected).toEqual([
      { name: "A-2", reason: "timestamp too far in the future" },
      { name: "A-3", reason: "unparseable timestamp" },
    ]);
  });

  it("refuses a nonsensical configuration", () => {
    expect(() => new TagStore({ maxTags: 0 })).toThrow(/maxTags/);
    expect(() => new TagStore({ historyCapacity: 0 })).toThrow(/historyCapacity/);
  });
});

describe("TagStore history", () => {
  it("returns samples oldest first within the requested window", () => {
    const { store } = storeAt();
    for (let second = 0; second < 10; second++) {
      store.ingest("sim", [sample("FT-1", second, second * 1000)]);
    }

    expect(store.getHistory("FT-1", 3)?.points).toEqual([
      [T0 + 6000, 6],
      [T0 + 7000, 7],
      [T0 + 8000, 8],
      [T0 + 9000, 9],
    ]);
    expect(store.getHistory("FT-1", 3600)?.points).toHaveLength(10);
  });

  it("never holds more than its capacity, dropping the oldest sample", () => {
    const { store } = storeAt({ historyCapacity: 5 });
    for (let second = 0; second < 12; second++) {
      store.ingest("sim", [sample("FT-1", second, second * 1000)]);
    }

    const points = store.getHistory("FT-1", 3600)?.points ?? [];
    expect(points).toHaveLength(5);
    expect(points.map(([, value]) => value)).toEqual([7, 8, 9, 10, 11]);
    expect(store.historyWindowSeconds).toBe(5);
    expect(store.stats().historyBytes).toBe(5 * 16);
  });

  it("keeps one sample per interval when the source scans faster", () => {
    const { store } = storeAt({ sampleIntervalMs: 1000 });
    // Four scans a second for three seconds.
    for (let step = 0; step < 12; step++) {
      store.ingest("sim", [sample("FT-1", step, step * 250)]);
    }

    const points = store.getHistory("FT-1", 3600)?.points ?? [];
    // Each slot holds the newest sample seen inside it.
    expect(points.map(([time]) => time - T0)).toEqual([250, 1250, 2250, 2750]);
    expect(points.map(([, value]) => value)).toEqual([1, 5, 9, 11]);
  });

  it("keeps every sample of a source scanning at the interval with a jittery timer", () => {
    const { store } = storeAt({ sampleIntervalMs: 1000 });
    // Alternately a few milliseconds late and early, as a one-second timer is.
    const offsets = [0, 1007, 2005, 2998, 4003, 4996, 6001];
    offsets.forEach((offset, index) => {
      store.ingest("sim", [sample("FT-1", index, offset)]);
    });

    const points = store.getHistory("FT-1", 3600)?.points ?? [];
    expect(points.map(([time]) => time - T0)).toEqual(offsets);
  });

  it("records booleans as 0 and 1 and keeps no history for text", () => {
    const { store } = storeAt();
    store.ingest("sim", [sample("M-1101", true, 0), sample("MODE", "AUTO", 0)]);
    store.ingest("sim", [sample("M-1101", false, 1000), sample("MODE", "MANUAL", 1000)]);

    expect(store.getHistory("M-1101", 60)?.points).toEqual([
      [T0, 1],
      [T0 + 1000, 0],
    ]);
    expect(store.getHistory("MODE", 60)).toEqual({ name: "MODE", unit: undefined, points: [] });
    expect(store.stats().tagsWithHistory).toBe(1);
  });

  it("ignores a slightly older sample in the trend but still shows it as latest", () => {
    const { store } = storeAt();
    store.ingest("sim", [sample("FT-1", 1, 5000)]);
    store.ingest("sim", [sample("FT-1", 2, 4000)]);

    expect(store.get("FT-1")?.value).toBe(2);
    expect(store.getHistory("FT-1", 60)?.points).toEqual([[T0 + 5000, 1]]);
  });

  it("restarts the trend when the source clock jumps back past the window", () => {
    const { store } = storeAt({ historyCapacity: 10 });
    store.ingest("sim", [sample("FT-1", 1, 100_000), sample("FT-1", 2, 101_000)]);
    store.ingest("sim", [sample("FT-1", 3, 1000)]);

    expect(store.getHistory("FT-1", 3600)?.points).toEqual([[T0 + 1000, 3]]);
  });

  it("measures the window back from the tag's newest sample, not the server clock", () => {
    const harness = storeAt();
    harness.store.ingest("sim", [sample("FT-1", 1, 0), sample("FT-1", 2, 1000)]);
    // An hour later with no new data the last minute of the trend is still there.
    harness.setNow(3_600_000);
    expect(harness.store.getHistory("FT-1", 60)?.points).toHaveLength(2);
  });

  it("returns undefined for a tag it has never seen", () => {
    const { store } = storeAt();
    expect(store.getHistory("NOPE-1", 60)).toBeUndefined();
  });
});
