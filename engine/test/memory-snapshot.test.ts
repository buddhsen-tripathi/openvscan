import * as schema from "@openvscan/db";
import {
  actOnFinding,
  addObservation,
  buildRewind,
  buildSnapshot,
  type MemoryDb,
  MemoryRangeError,
  recordPullRequestClosed,
  recordReview,
  rewindMarkdown,
  rewindPeriod,
  setMemoryEnabled,
  snapshotMarkdown,
} from "@openvscan/memory";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryTestDb } from "./memory-fixture";

/**
 * Snapshot and rewind over a small, hand-counted history (fixture clock
 * starts 2026-11-01 00:00 UTC and ticks a minute per step):
 *
 *   #10  a1  SQL injection (high, on its diff) + XSS (medium, AI: false positive)
 *        a2  XSS only, then #10 merges: the SQL injection is a verified fix
 *   #11  b1  SQL injection again (came back) + a secret (critical, on its diff)
 *   main c1  the secret (a branch run)
 *   then a maintainer confirms the secret is real and writes a convention.
 */

let t: Awaited<ReturnType<typeof memoryTestDb>>;
let db: MemoryDb;
let mergedAt: Date;
let beforeB1: Date;
const START = new Date(Date.UTC(2026, 9, 31));

beforeAll(async () => {
  t = await memoryTestDb();
  db = t.db;
  await setMemoryEnabled(db, { repositoryId: "r1", enabled: true, actorId: "u1" });
  // Turned on before any of the fixture's reviews.
  await db
    .update(schema.memoryEvent)
    .set({ observedAt: START })
    .where(eq(schema.memoryEvent.type, "memory_enabled"));

  await t.addPr("pr1", 10, "a2", "merged");
  await t.addRun("a1", {
    headSha: "a1",
    pr: "pr1",
    findings: [
      { inDiff: true, ruleId: "sqli", cwe: "CWE-89" },
      { fingerprint: "fp-xss", ruleId: "xss", title: "XSS", severity: "medium", filePath: "src/web/view.ts", aiVerdict: "false_positive" },
    ],
  });
  await t.addRun("a2", {
    headSha: "a2",
    pr: "pr1",
    findings: [{ fingerprint: "fp-xss", ruleId: "xss", title: "XSS", severity: "medium", filePath: "src/web/view.ts", aiVerdict: "false_positive" }],
  });
  for (const id of ["a1", "a2"]) await recordReview(db, id);
  mergedAt = t.tick();
  await recordPullRequestClosed(db, { pullRequestId: "pr1", merged: true, headSha: "a2", mergeCommitSha: "m10", closedAt: mergedAt });
  beforeB1 = t.tick();

  await t.addPr("pr2", 11, "b1");
  await t.addRun("b1", {
    headSha: "b1",
    pr: "pr2",
    findings: [
      { inDiff: true, ruleId: "sqli", cwe: "CWE-89" },
      { fingerprint: "fp-secret", source: "gitleaks", ruleId: "aws-key", title: "AWS key", severity: "critical", filePath: "config/keys.ts", inDiff: true },
    ],
  });
  await t.addRun("c1", {
    headSha: "c1",
    pr: null,
    findings: [{ fingerprint: "fp-secret", source: "gitleaks", ruleId: "aws-key", title: "AWS key", severity: "critical", filePath: "config/keys.ts" }],
  });
  for (const id of ["b1", "c1"]) await recordReview(db, id);

  const secret = await db.query.memoryFinding.findFirst({ where: eq(schema.memoryFinding.fingerprint, "fp-secret") });
  await actOnFinding(db, { repositoryId: "r1", findingId: secret?.id ?? "", action: "confirm", actorId: "u1" });
  await addObservation(db, {
    repositoryId: "r1",
    actorId: "u1",
    type: "convention",
    statement: "Queries go through the db/sql tagged template.",
    scopePaths: ["src/db/**"],
  });
}, 60_000);

afterAll(async () => {
  await t?.proxy.dispose();
});

describe("snapshot", () => {
  it("lists verified observations with their basis and evidence, and the open findings", async () => {
    const s = await buildSnapshot(db, "r1");
    expect(s.historical).toBe(false);
    expect(s.repository).toBe("acme/app");
    expect(s.notes.convention.map((n) => [n.statement, n.basis])).toEqual([
      ["Queries go through the db/sql tagged template.", "maintainer"],
    ]);
    expect(s.notes.remediation).toHaveLength(1);
    const fix = s.notes.remediation[0];
    expect(fix?.basis).toBe("engine");
    expect(fix?.evidence.map((e) => e.url)).toContain("https://github.com/acme/app/pull/10");

    // Open: SQL injection (came back), XSS, the secret. Nothing is resolved now.
    expect(s.findings).toMatchObject({
      open: 3,
      bySeverity: { critical: 1, high: 1, medium: 1, low: 0, info: 0 },
      fixedVerified: 0,
      fixedByMaintainer: 0,
      recurring: 1,
      maintainerFalsePositives: 0,
    });
    expect(s.findings.areas.map((a) => [a.component, a.open, a.highest])).toEqual([
      ["config", 1, "critical"],
      ["src", 1, "high"],
      ["src/web", 1, "medium"],
    ]);
    expect(s.unreviewed).toBe(0);

    const md = snapshotMarkdown(s);
    expect(md).toContain("# Repository memory: acme/app");
    expect(md).toContain("Written by a maintainer");
    expect(md).toContain("](https://github.com/acme/app/pull/10)");
  });

  it("as of a past date, leaves out what came later and counts the fix that later came back", async () => {
    const s = await buildSnapshot(db, "r1", { asOf: beforeB1 });
    expect(s.historical).toBe(true);
    // The convention was written later.
    expect(s.notes.convention).toEqual([]);
    expect(s.notes.remediation).toHaveLength(1);
    expect(s.unreviewed).toBeNull();
    // Then: only the XSS was open; the SQL injection was fixed (it came back in #11, later).
    expect(s.findings).toMatchObject({ open: 1, bySeverity: { medium: 1, high: 0, critical: 0 }, fixedVerified: 1, recurring: 0 });
    expect(snapshotMarkdown(s)).toContain("observation statuses are current");
  });
});

describe("rewind", () => {
  it("counts the period from memory's records, by pull request and by fingerprint", async () => {
    const r = await buildRewind(db, "r1", { from: START, to: new Date() });
    expect(r.coverage.complete).toBe(true);
    expect(r.reviews).toMatchObject({
      runs: 4,
      pullRequests: 2,
      branchRuns: 1,
      conclusions: { pass: 4, fail: 0, neutral: 0 },
      ai: { ok: 0, failed: 0, off: 4 },
    });
    expect(r.merges).toEqual({ merged: 1, closedUnmerged: 0, unverifiable: 0 });
    expect(r.findings).toMatchObject({
      new: 3,
      bySeverity: { critical: 1, high: 1, medium: 1 },
      bySource: { opengrep: 2, gitleaks: 1 },
      introducedByPr: 2,
      stillOpen: 3,
    });
    expect(r.fixes).toEqual({ verified: 1, byMaintainer: 0 });
    expect(r.recurring).toBe(1);
    expect(r.verdicts).toEqual({ maintainerFalsePositive: 0, maintainerConfirmed: 1, aiDismissedOnly: 1 });
    expect(r.observations.added).toMatchObject({ convention: 1, remediation: 1 });
    expect(r.caveats.some((c) => c.includes("% of this period"))).toBe(false);

    const md = rewindMarkdown(r);
    expect(md).toContain("2 pull requests reviewed, in 4 completed runs (1 branch run)");
    expect(md).toContain("1 verified by a merged pull request");
  });

  it("flags a period memory has no data for", async () => {
    const r = await buildRewind(db, "r1", { from: new Date(Date.UTC(2026, 9, 1)), to: START });
    expect(r.coverage).toMatchObject({ complete: false, coveredDays: 0 });
    expect(r.reviews.runs).toBe(0);
    expect(r.caveats[0]).toMatch(/no data for this period/);
  });

  it("only counts what happened inside the period", async () => {
    const r = await buildRewind(db, "r1", { from: START, to: mergedAt });
    expect(r.reviews.runs).toBe(2);
    expect(r.reviews.pullRequests).toBe(1);
    expect(r.findings.new).toBe(2);
    expect(r.fixes.verified).toBe(1);
    expect(r.verdicts.maintainerConfirmed).toBe(0);
  });

  it("rejects backwards or overlong ranges", () => {
    expect(() => rewindPeriod(new Date(Date.UTC(2026, 5, 2)), new Date(Date.UTC(2026, 5, 1)))).toThrow(MemoryRangeError);
    expect(() => rewindPeriod(new Date(Date.UTC(2024, 0, 1)), new Date(Date.UTC(2026, 0, 1)))).toThrow(/at most 366 days/);
    const now = new Date(Date.UTC(2026, 10, 29));
    expect(rewindPeriod(new Date(Date.UTC(2026, 10, 1)), new Date(Date.UTC(2027, 0, 1)), now).to).toEqual(now);
  });
});
