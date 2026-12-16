import { describe, expect, it } from "vitest";

import { appPath, isApiPath, webSocketUrl } from "../base-path";
import { areaFor, compareAreas, isMotorTag, loopNumber, operatorFromQuery } from "../plant-areas";

describe("client base path", () => {
  it("leaves paths alone at the root and prefixes them otherwise", () => {
    expect(appPath("/api/sites", "/")).toBe("/api/sites");
    expect(appPath("/api/sites", "/scada")).toBe("/scada/api/sites");
    expect(appPath("/plant", "/scada")).toBe("/scada/plant");
  });

  it("recognises API paths without matching look-alikes", () => {
    expect(isApiPath("/api")).toBe(true);
    expect(isApiPath("/api/v2/tags")).toBe(true);
    expect(isApiPath("/api?x=1")).toBe(true);
    expect(isApiPath("/apiary")).toBe(false);
    expect(isApiPath("/scada/api/v2/tags")).toBe(false);
  });

  it("forms same-origin WebSocket URLs under the prefix", () => {
    const http = { protocol: "http:", host: "127.0.0.1:5000" };
    const https = { protocol: "https:", host: "game.example.com" };
    expect(webSocketUrl("/ws/tags", http, "/")).toBe("ws://127.0.0.1:5000/ws/tags");
    expect(webSocketUrl("/ws/tags", https, "/scada")).toBe("wss://game.example.com/scada/ws/tags");
  });
});

describe("plant areas", () => {
  it("places a tag by the thousands digit of its loop number", () => {
    expect(areaFor("FT-1010").key).toBe("prep");
    expect(areaFor("TT-2140").key).toBe("extraction");
    expect(areaFor("FT-3250").key).toBe("refinery");
    expect(areaFor("PT-4010").key).toBe("utilities");
    expect(areaFor("M-5121").key).toBe("meal");
  });

  it("puts tags it cannot place in Other, including Receiving's 0xxx loops", () => {
    expect(areaFor("WT-0110").key).toBe("other");
    expect(areaFor("MODE").key).toBe("other");
    expect(areaFor("FT-9000").key).toBe("other");
  });

  it("lets declared metadata override the number", () => {
    expect(areaFor("WT-0110", "Receiving").key).toBe("receiving");
    expect(areaFor("FT-3250", "extraction / DT").key).toBe("extraction");
    expect(areaFor("FT-3250", "  ").key).toBe("refinery");
  });

  it("gives an unknown declared area its own panel after the known ones", () => {
    const loading = areaFor("FT-7001", "Loadout");
    expect(loading).toMatchObject({ key: "declared:loadout", label: "Loadout" });
    expect(compareAreas(areaFor("M-5121"), loading)).toBeLessThan(0);
    expect(compareAreas(loading, areaFor("MODE"))).toBeLessThan(0);
  });

  it("orders the known areas in process order", () => {
    const keys = ["M-5121", "PT-4010", "FT-3250", "TT-2140", "FT-1010"]
      .map((name) => areaFor(name))
      .sort(compareAreas)
      .map((area) => area.key);
    expect(keys).toEqual(["prep", "extraction", "refinery", "utilities", "meal"]);
    expect(compareAreas(areaFor("X", "Receiving"), areaFor("FT-1010"))).toBeLessThan(0);
  });

  it("reads the loop number", () => {
    expect(loopNumber("FT-3250")).toBe("3250");
    expect(loopNumber("FIC3250A")).toBe("3250");
    expect(loopNumber("M-12")).toBeNull();
  });

  it("treats M-tags with an on/off value as motors", () => {
    expect(isMotorTag("M-1101", true)).toBe(true);
    expect(isMotorTag("M-1101", 0)).toBe(true);
    expect(isMotorTag("M-1101", 42.5)).toBe(false);
    expect(isMotorTag("MT-0130", 12.6)).toBe(false);
    expect(isMotorTag("XS-2001", true)).toBe(false);
  });
});

describe("operator name from the query", () => {
  it("accepts plain names", () => {
    expect(operatorFromQuery("?operator=Nick%20F")).toBe("Nick F");
    expect(operatorFromQuery("?operator=O'Brien-Smith")).toBe("O'Brien-Smith");
    expect(operatorFromQuery("?operator=Zo%C3%AB")).toBe("Zoë");
  });

  it("discards markup, empty and overlong values", () => {
    expect(operatorFromQuery("?operator=%3Cscript%3Ealert(1)%3C/script%3E")).toBeNull();
    expect(operatorFromQuery("?operator=a%22onmouseover%3D1")).toBeNull();
    expect(operatorFromQuery("?operator=")).toBeNull();
    expect(operatorFromQuery("")).toBeNull();
    expect(operatorFromQuery(`?operator=${"a".repeat(41)}`)).toBeNull();
  });
});
