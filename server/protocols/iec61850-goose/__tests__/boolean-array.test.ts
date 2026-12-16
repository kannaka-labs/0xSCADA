import { describe, it, expect } from "vitest";
import { decodeDataValue, readTlv, parseGoosePdu, parseGooseFrame, GooseParseError } from "../frame-parser.js";
import { tlv, data, buildPdu, buildFrame } from "./fixtures.js";

function member(content: number[], tag = 0x8e) {
  return decodeDataValue(readTlv(tlv(tag, Buffer.from(content)), 0));
}
function pdu(members: Buffer[]) {
  return buildPdu({ gocbRef: "X/LLN0$GO$g", datSet: "X/LLN0$DS",
    timeAllowedToLive: 1000, stNum: 1, sqNum: 0, allData: members });
}
describe("BOOLEAN_ARRAY primitive partial candidate", () => {
  it("decodes one complete MSB-first octet", () => {
    expect(member([0, 0xa0])).toEqual({ type: "booleanarray", value: [true, false, true, false, false, false, false, false] });
  });
  it("decodes the zero-length value", () => {
    expect(member([0])).toEqual({ type: "booleanarray", value: [] });
  });
  it("ignores unused BER padding bits", () => {
    expect(member([7, 0xff])).toEqual({ type: "booleanarray", value: [true] });
  });
  it("retains a significant false bit", () => {
    expect(member([7, 0])).toEqual({ type: "booleanarray", value: [false] });
  });
  it("crosses an octet boundary", () => {
    expect(member([4, 0x80, 0xf0])).toEqual({ type: "booleanarray",
      value: [true, false, false, false, false, false, false, false, true, true, true, true] });
  });
  it("maps a missing prefix to GooseParseError", () => {
    expect(() => member([])).toThrow(GooseParseError);
  });
  it("maps an invalid unused count to GooseParseError", () => {
    expect(() => member([8, 0])).toThrow(GooseParseError);
  });
  it("maps nonzero empty unused count to GooseParseError", () => {
    expect(() => member([1])).toThrow(GooseParseError);
  });
  it("does not apply the Quality heuristic to tag0x8e", () => {
    expect(member([3, 0, 0])).toEqual({ type: "booleanarray", value: Array(13).fill(false) });
  });
  it("decodes a member nested in a structure", () => {
    const structure = tlv(0xa2, Buffer.concat([tlv(0x8e, Buffer.from([7, 0x80])), data.int(5)]));
    expect(decodeDataValue(readTlv(structure, 0))).toEqual({ type: "structure",
      value: [{ type: "booleanarray", value: [true] }, { type: "int", value: 5 }] });
  });
  it("preserves dataset order through the full frame", () => {
    const parsed = parseGooseFrame(buildFrame(pdu([data.boolean(true), tlv(0x8e, Buffer.from([7, 0x80])), data.int(9)])));
    expect(parsed.pdu.allData).toEqual([{ type: "boolean", value: true },
      { type: "booleanarray", value: [true] }, { type: "int", value: 9 }]);
  });
  it("leaves the existing tag0x84 Quality mapping intact", () => {
    expect(decodeDataValue(readTlv(data.quality({ validity: "good" }), 0)).type).toBe("quality");
  });
  it("keeps BINARY_TIME and BCD explicitly unfinished", () => {
    expect(member([0, 0, 0, 0], 0x8c).type).toBe("unknown");
    expect(member([0x12], 0x8d).type).toBe("unknown");
  });
  it("leaves constructed content outside this primitive candidate", () => {
    const parsed = parseGoosePdu(pdu([tlv(0xae, tlv(3, Buffer.from([7, 0x80])))]));
    expect(parsed.allData[0].type).toBe("unknown");
  });
});
