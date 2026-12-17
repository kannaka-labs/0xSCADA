import { describe, it, expect } from "vitest";
import { decodeDataValue, readTlv, parseGooseFrame, GooseParseError } from "../frame-parser.js";
import { GooseSubscription, type GooseSubscriptionConfig } from "../subscription.js";
import { tlv, canonicalFrame, data } from "./fixtures.js";

const binary = (octets: number[], tag = 0x8c) => tlv(tag, Buffer.from(octets));
const member = (octets: number[]) => decodeDataValue(readTlv(binary(octets), 0));
const midnight = [0, 0, 0, 0];
const config: GooseSubscriptionConfig = {
  gocbRef: "IED1LD0/LLN0$GO$gcb01", appId: 0x3001,
  dataset: [{ tagName: "IED1/Time", type: "binarytime" }],
};
const parsed = (octets: number[]) => parseGooseFrame(canonicalFrame({ allData: [binary(octets)] }));
describe("BINARY_TIME nominal-day partial continuation", () => {
  it("does not invent a date for four octets", () => {
    expect(member(midnight)).toEqual({ type: "binarytime", value:
      { format: "time-of-day", millisecondsSinceMidnight: 0, timeOfDay: "00:00:00.000" } });
  });
  it("dates six octets from 1984 UTC", () => {
    expect(member([...midnight, 0, 0])).toEqual({ type: "binarytime", value:
      { format: "dated", millisecondsSinceMidnight: 0, daysSince1984: 0, isoTimestamp: "1984-01-01T00:00:00.000Z" } });
  });
  it("keeps millisecond precision at the end of the maximum day", () => {
    expect(member([5, 38, 91, 255, 255, 255])).toMatchObject({ value:
      { millisecondsSinceMidnight: 86399999, daysSince1984: 65535, isoTimestamp: "2163-06-06T23:59:59.999Z" } });
  });
  it("reads the day field big-endian", () => {
    expect(member([...midnight, 1, 0])).toMatchObject({ value: { daysSince1984: 256 } });
  });
  it("rejects short, intermediate and trailing content lengths", () => {
    for (const n of [0, 1, 2, 3, 5, 7, 8]) expect(() => member(Array(n).fill(0))).toThrow(GooseParseError);
  });
  it("rejects day overflow instead of silently rolling to tomorrow", () => {
    expect(() => member([5, 38, 92, 0])).toThrow("MILLISECONDS_RANGE");
  });
  it("applies the same day limit to the dated form, and keeps its last millisecond", () => {
    expect(() => member([5, 38, 92, 0, 0, 1])).toThrow("MILLISECONDS_RANGE");
    expect(member([5, 38, 91, 255, 0, 1])).toMatchObject({ value: { isoTimestamp: "1984-01-02T23:59:59.999Z" } });
  });
  it("rejects a frame whose only fault is an out-of-range time, at the top level", () => {
    expect(() => parsed([5, 38, 92, 0])).toThrow(GooseParseError);
  });
  it("does not turn a malformed unsigned field into a negative time", () => {
    expect(() => member([255, 255, 255, 255])).toThrow(GooseParseError);
  });
  it("retains the member in the full-frame dataset order", () => {
    const frame = parseGooseFrame(canonicalFrame({ allData: [data.boolean(true), binary(midnight), data.int(9)] }));
    expect(frame.pdu.allData.map(v => v.type)).toEqual(["boolean", "binarytime", "int"]);
  });
  it("decodes dated members nested in structures", () => {
    const nested = tlv(0xa2, binary([...midnight, 0, 1]));
    expect(decodeDataValue(readTlv(nested, 0))).toMatchObject({ type: "structure", value:
      [{ type: "binarytime", value: { isoTimestamp: "1984-01-02T00:00:00.000Z" } }] });
  });
  it("rejects an entire frame containing malformed nested content", () => {
    const bad = tlv(0xa2, binary([0]));
    expect(() => parseGooseFrame(canonicalFrame({ allData: [bad] }))).toThrow(GooseParseError);
  });
  it("allows the runtime configuration to declare binarytime", () => {
    expect(() => new GooseSubscription(config)).not.toThrow();
  });
  it("projects undated content with an explicit time-of-day prefix", () => {
    const result = new GooseSubscription(config).validate(parsed([0, 0, 3, 232]), 1_700_000_000_010);
    expect(result.accepted).toBe(true);
    if (result.accepted) expect(result.updates[0].value).toBe("time-of-day:00:00:01.000");
  });
  it("projects dated content to its ISO timestamp", () => {
    const result = new GooseSubscription(config).validate(parsed([...midnight, 0, 1]), 1_700_000_000_010);
    expect(result.accepted).toBe(true);
    if (result.accepted) expect(result.updates[0].value).toBe("1984-01-02T00:00:00.000Z");
  });
  it("does not accept visible strings merely because the projection is a string", () => {
    const wrong = new GooseSubscription({ ...config, dataset: [{ tagName: "IED1/Time", type: "visiblestring" }] })
      .validate(parsed(midnight), 1_700_000_000_010);
    expect(wrong.accepted).toBe(false);
    if (!wrong.accepted) expect(wrong.reason).toBe("dataset_shape");
  });
  it("keeps constructed BINARY_TIME and BCD outside this partial change", () => {
    expect(decodeDataValue(readTlv(binary(midnight, 0xac), 0)).type).toBe("unknown");
    expect(decodeDataValue(readTlv(binary([0x12], 0x8d), 0)).type).toBe("unknown");
  });
  it("retains primitive BOOLEAN_ARRAY from the merged predecessor", () => {
    expect(decodeDataValue(readTlv(binary([7, 128], 0x8e), 0))).toEqual({ type: "booleanarray", value: [true] });
  });
});
