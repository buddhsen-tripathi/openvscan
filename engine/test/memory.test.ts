import { collapseRunFindings, coveragePeriods, fixedByMerge, MEMORY_FINDINGS_PER_RUN, type RunFinding } from "@openvscan/memory";
import { describe, expect, it } from "vitest";

const f = (over: Partial<RunFinding>): RunFinding => ({
  fingerprint: "fp",
  source: "opengrep",
  ruleId: "r",
  cwe: null,
  title: "t",
  severity: "medium",
  filePath: "a.ts",
  inDiff: false,
  aiVerdict: null,
  ...over,
});

describe("collapseRunFindings", () => {
  it("keeps one entry per fingerprint, the worst severity, in diff if either was", () => {
    const out = collapseRunFindings([
      f({ severity: "low", title: "low one" }),
      f({ severity: "high", title: "high one", inDiff: true }),
      f({ fingerprint: "other", aiVerdict: "confirmed" }),
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ fingerprint: "fp", severity: "high", title: "high one", inDiff: true });
  });

  it("caps a run, keeping the most severe", () => {
    const many = Array.from({ length: MEMORY_FINDINGS_PER_RUN + 10 }, (_, i) =>
      f({ fingerprint: `fp${i}`, severity: i === MEMORY_FINDINGS_PER_RUN + 9 ? "critical" : "info" }),
    );
    const out = collapseRunFindings(many);
    expect(out).toHaveLength(MEMORY_FINDINGS_PER_RUN);
    expect(out[0].severity).toBe("critical");
  });
});

describe("fixedByMerge", () => {
  const final = {
    fingerprints: new Set(["still"]),
    scannerStats: {
      opengrep: { status: "ok" as const, findings: 1 },
      osv: { status: "failed" as const, findings: 0 },
      gitleaks: { status: "skipped" as const, findings: 0 },
    },
    ignorePaths: ["vendor/**"],
  };

  it("counts a finding the scanner stopped reporting on a clean run", () => {
    expect(fixedByMerge([{ fingerprint: "gone", source: "opengrep", filePath: "a.ts" }], final)).toEqual(["gone"]);
  });

  it("doesn't count what merely went missing", () => {
    const earlier = [
      { fingerprint: "still", source: "opengrep" as const, filePath: "a.ts" },
      { fingerprint: "ai", source: "ai" as const, filePath: "a.ts" },
      { fingerprint: "failed", source: "osv" as const, filePath: "package-lock.json" },
      { fingerprint: "skipped", source: "gitleaks" as const, filePath: "a.ts" },
      { fingerprint: "absent", source: "trivy" as const, filePath: "Dockerfile" },
      { fingerprint: "ignored", source: "opengrep" as const, filePath: "vendor/x.js" },
    ];
    expect(fixedByMerge(earlier, final)).toEqual([]);
  });

  it("lists each fingerprint once", () => {
    const e = { fingerprint: "gone", source: "opengrep" as const, filePath: "a.ts" };
    expect(fixedByMerge([e, e], final)).toEqual(["gone"]);
  });
});

describe("coveragePeriods", () => {
  const at = (d: string) => new Date(`2026-11-${d}T00:00:00Z`);
  it("pairs enable and disable events, ignoring repeats", () => {
    expect(
      coveragePeriods([
        { type: "memory_disabled", observedAt: at("01") },
        { type: "memory_enabled", observedAt: at("02") },
        { type: "memory_enabled", observedAt: at("03") },
        { type: "memory_disabled", observedAt: at("05") },
        { type: "memory_enabled", observedAt: at("10") },
      ]),
    ).toEqual([
      { from: at("02"), to: at("05") },
      { from: at("10"), to: null },
    ]);
  });
});
