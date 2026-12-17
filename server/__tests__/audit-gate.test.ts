/**
 * The Security Audit gate (scripts/audit-gate.mjs): an exception excuses one
 * advisory at named install paths until a date, and nothing wider.
 */
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs script, no type declarations
import { evaluate } from "../../scripts/audit-gate.mjs";

const ZOD = "https://github.com/advisories/GHSA-mrhx-c7xc-m3w5";
const WS = "https://github.com/advisories/GHSA-37g9-w4hg-h9qr";
const leaf = (severity: string, nodes: string[], url: string) => ({
  severity, nodes, via: [{ url, title: "t" }], effects: [],
});
const dependent = (severity: string, nodes: string[], via: string[]) => ({ severity, nodes, via, effects: [] });
const report = (vulnerabilities: Record<string, unknown>) => ({ vulnerabilities, metadata: { vulnerabilities: {} } });
const exception = { advisory: "GHSA-mrhx-c7xc-m3w5", paths: ["node_modules/hardhat"], reason: "r", expires: "2027-03-31" };
const today = new Date("2026-12-17T00:00:00Z");

const nested = {
  zod: leaf("high", ["node_modules/hardhat/node_modules/zod"], ZOD),
  "hardhat-zod-utils": dependent("high", ["node_modules/hardhat/node_modules/hardhat-zod-utils"], ["zod"]),
  hardhat: dependent("high", ["node_modules/hardhat"], ["hardhat-zod-utils", "zod"]),
};

describe("audit gate", () => {
  it("passes a clean report with no exceptions", () => {
    expect(evaluate(report({}), [], today).failures).toEqual([]);
  });

  it("fails a high finding that has no exception", () => {
    const { failures } = evaluate(report({ ws: leaf("high", ["node_modules/ws"], WS) }), [], today);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("GHSA-37g9-w4hg-h9qr");
  });

  it("does not gate moderate findings", () => {
    expect(evaluate(report({ glob: leaf("moderate", ["node_modules/glob"], WS) }), [], today).failures).toEqual([]);
  });

  it("excuses the advisory and its dependents inside the named path", () => {
    const { failures, excused } = evaluate(report(nested), [exception], today);
    expect(failures).toEqual([]);
    expect(excused).toHaveLength(3);
  });

  it("fails when the same advisory also sits outside the named path", () => {
    const vulns = { ...nested, zod: leaf("high", ["node_modules/hardhat/node_modules/zod", "node_modules/zod"], ZOD) };
    const { failures } = evaluate(report(vulns), [exception], today);
    expect(failures).toHaveLength(3);
    expect(failures.join("\n")).toContain("node_modules/zod");
    expect(failures.join("\n")).not.toContain("matches nothing");
  });

  it("does not let a path prefix excuse a sibling package", () => {
    const vulns = { zod: leaf("high", ["node_modules/hardhat-extra/node_modules/zod"], ZOD) };
    expect(evaluate(report(vulns), [exception], today).failures).toHaveLength(1);
  });

  it("still fails a second, unexcused advisory in an excused package's dependents", () => {
    const vulns = { ...nested, ws: leaf("high", ["node_modules/hardhat/node_modules/ws"], WS),
      hardhat: dependent("high", ["node_modules/hardhat"], ["zod", "ws"]) };
    const { failures } = evaluate(report(vulns), [exception], today);
    expect(failures.some((f: string) => f.startsWith("high: ws"))).toBe(true);
    expect(failures.some((f: string) => f.startsWith("high: hardhat "))).toBe(true);
  });

  it("fails once the exception has expired", () => {
    const { failures } = evaluate(report(nested), [exception], new Date("2027-04-01T00:00:01Z"));
    expect(failures.join("\n")).toContain("expired on 2027-03-31");
    expect(failures.length).toBeGreaterThan(1);
  });

  it("fails an exception that matches nothing, so it gets removed", () => {
    const { failures } = evaluate(report({}), [exception], today);
    expect(failures).toEqual([expect.stringContaining("matches nothing")]);
  });
});
