#!/usr/bin/env node
/**
 * Security Audit gate: `npm audit` at high and critical, with a short,
 * written list of exceptions.
 *
 * `npm audit --audit-level=high` has no way to excuse one finding, so a single
 * advisory with no available fix keeps the job red and hides every new one.
 * This gate fails on any high or critical finding that is not excused in
 * scripts/audit-allowlist.json, and an exception is narrow on purpose:
 *
 *   - it names one advisory (GHSA id);
 *   - it names the install paths where that advisory may appear, so the same
 *     advisory anywhere else still fails;
 *   - it carries a reason and an expiry date, after which it fails again;
 *   - an exception that no longer matches anything fails too, so it is removed.
 *
 *   node scripts/audit-gate.mjs                 runs `npm audit --json`
 *   node scripts/audit-gate.mjs report.json     reads a saved report
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const GATED = new Set(["high", "critical"]);
const ghsa = (url) => /GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}/i.exec(url ?? "")?.[0] ?? null;

/**
 * @param {object} report    parsed `npm audit --json`
 * @param {Array<{advisory:string, paths:string[], reason:string, expires:string}>} allowlist
 * @param {Date} today
 * @returns {{failures:string[], excused:string[]}}
 */
export function evaluate(report, allowlist, today = new Date()) {
  const vulns = report.vulnerabilities ?? {};
  const failures = [];
  const excused = [];
  const used = new Set();

  const live = allowlist.filter((entry) => {
    if (new Date(`${entry.expires}T23:59:59Z`) >= today) return true;
    failures.push(`exception for ${entry.advisory} expired on ${entry.expires}: renew it with a reason, or fix the finding`);
    return false;
  });

  /** Why a package's own advisories are not all excused, or null when they are. */
  const ownProblem = (name) => {
    const v = vulns[name];
    for (const via of v.via) {
      if (typeof via === "string") continue;
      const id = ghsa(via.url);
      const entry = live.find((e) => e.advisory === id);
      if (!entry) return `${id ?? via.url} (${via.title})`;
      used.add(entry.advisory);
      const outside = v.nodes.filter((node) => !entry.paths.some((p) => node === p || node.startsWith(`${p}/`)));
      if (outside.length) return `${id} is excused only under ${entry.paths.join(", ")}, but is also at ${outside.join(", ")}`;
    }
    return null;
  };

  const memo = new Map();
  const problem = (name, seen = new Set()) => {
    if (memo.has(name)) return memo.get(name);
    if (seen.has(name)) return null;
    seen.add(name);
    const v = vulns[name];
    let why = v ? ownProblem(name) : `"${name}" is named as a cause but is not in the report`;
    if (!why && v) {
      for (const via of v.via) {
        if (typeof via !== "string") continue;
        const inner = problem(via, seen);
        if (inner) { why = `via ${via}: ${inner}`; break; }
      }
    }
    memo.set(name, why);
    return why;
  };

  for (const [name, v] of Object.entries(vulns)) {
    if (!GATED.has(v.severity)) continue;
    const why = problem(name);
    if (why) failures.push(`${v.severity}: ${name} - ${why}`);
    else excused.push(`${v.severity}: ${name}`);
  }

  for (const entry of live) {
    if (!used.has(entry.advisory)) {
      failures.push(`exception for ${entry.advisory} matches nothing in this audit: remove it from the allowlist`);
    }
  }
  return { failures, excused };
}

function main() {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const allowlist = JSON.parse(readFileSync(`${here}audit-allowlist.json`, "utf8")).exceptions;
  let raw;
  if (process.argv[2]) {
    raw = readFileSync(process.argv[2], "utf8");
  } else {
    try {
      raw = execSync("npm audit --json", { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] });
    } catch (err) {
      raw = err.stdout; // npm audit exits non-zero whenever it finds anything
      if (!raw) throw err;
    }
  }
  const report = JSON.parse(raw);
  if (!report.vulnerabilities || !report.metadata) {
    console.error("audit-gate: npm audit did not return a report");
    console.error(raw.slice(0, 2000));
    process.exit(2);
  }
  const { failures, excused } = evaluate(report, allowlist);
  const counts = report.metadata.vulnerabilities;
  console.log(`npm audit: ${counts.critical} critical, ${counts.high} high, ${counts.moderate} moderate, ${counts.low} low`);
  for (const line of excused) console.log(`  excused  ${line}`);
  for (const entry of allowlist) console.log(`  exception ${entry.advisory} until ${entry.expires}: ${entry.reason}`);
  if (failures.length) {
    for (const line of failures) console.error(`  FAIL  ${line}`);
    process.exit(1);
  }
  console.log("audit-gate: no high or critical finding outside the written exceptions");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
