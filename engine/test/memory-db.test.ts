import * as schema from "@openvscan/db";
import {
  deleteMemory,
  MemoryConflictError,
  type MemoryDb,
  memoryStatus,
  recordPullRequestClosed,
  recordReview,
  setMemoryEnabled,
} from "@openvscan/memory";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryTestDb } from "./memory-fixture";

let t: Awaited<ReturnType<typeof memoryTestDb>>;
let db: MemoryDb;
const tick = () => t.tick();
const addRun = (...a: Parameters<typeof t.addRun>) => t.addRun(...a);

beforeAll(async () => {
  t = await memoryTestDb();
  db = t.db;
  await t.addPr("pr1", 48, "head2");
}, 60_000);

afterAll(async () => {
  await t?.proxy.dispose();
});

const finding = (fp: string) =>
  db.query.memoryFinding.findFirst({ where: eq(schema.memoryFinding.fingerprint, fp) });

describe("repository memory in D1", () => {
  it("records nothing while memory is off", async () => {
    await addRun("run0", { headSha: "head0", findings: [{}] });
    expect(await recordReview(db, "run0")).toEqual({ recorded: false, reason: "memory is off" });
  });

  it("turns on with compare-and-set", async () => {
    await expect(setMemoryEnabled(db, { repositoryId: "r1", enabled: true, actorId: "u1", expectedRevision: 5 })).rejects.toBeInstanceOf(
      MemoryConflictError,
    );
    expect(await setMemoryEnabled(db, { repositoryId: "r1", enabled: true, actorId: "u1", expectedRevision: 0 })).toEqual({
      enabled: true,
      revision: 1,
    });
  });

  it("folds runs into one row per fingerprint, once per run", async () => {
    await addRun("run1", { headSha: "head1", findings: [{ inDiff: true }, { fingerprint: "fp-other", severity: "low" }] });
    expect(await recordReview(db, "run1")).toEqual({ recorded: true, findings: 2 });
    // A retried step: already journaled.
    expect(await recordReview(db, "run1")).toEqual({ recorded: false, reason: "already recorded" });

    const row = await finding("fp-sqli");
    expect(row).toMatchObject({ status: "open", runCount: 1, prNumbers: [48], seenInDiff: true, firstRunId: "run1" });
  });

  it("updates history on the next run of the same pull request", async () => {
    await addRun("run1b", { headSha: "head1b", findings: [{ severity: "critical", aiVerdict: "confirmed" }] });
    await recordReview(db, "run1b");
    const row = await finding("fp-sqli");
    expect(row).toMatchObject({ runCount: 2, severity: "critical", aiVerdict: "confirmed", lastRunId: "run1b", prNumbers: [48] });
    expect(row?.seenInDiff).toBe(true);
  });

  it("marks what a merged pull request fixed", async () => {
    // Final review of the merged head: the SQL injection is gone, the other stays.
    await addRun("run2", { headSha: "head2", findings: [{ fingerprint: "fp-other", severity: "low" }] });
    await recordReview(db, "run2");
    const closedAt = tick();
    expect(
      await recordPullRequestClosed(db, { pullRequestId: "pr1", merged: true, headSha: "head2", mergeCommitSha: "m1", closedAt }),
    ).toEqual({ recorded: true, findings: 1, stale: 0 });
    expect(await finding("fp-sqli")).toMatchObject({
      status: "resolved",
      resolution: "fixed_in_pr",
      resolvedPrNumber: 48,
      resolvedCommitSha: "m1",
    });
    expect(await finding("fp-other")).toMatchObject({ status: "open" });
    // A redelivered webhook changes nothing.
    expect(
      await recordPullRequestClosed(db, { pullRequestId: "pr1", merged: true, headSha: "head2", mergeCommitSha: "m1", closedAt }),
    ).toEqual({ recorded: false, reason: "already recorded" });
  });

  it("counts a recurrence when a fixed finding comes back", async () => {
    await addRun("run3", { headSha: "head3", pr: null, findings: [{}] });
    await recordReview(db, "run3");
    expect(await finding("fp-sqli")).toMatchObject({ status: "open", recurrences: 1, runCount: 3, prNumbers: [48] });
  });

  it("summarises status and coverage", async () => {
    const s = await memoryStatus(db, "r1");
    expect(s).toMatchObject({ enabled: true, revision: 1, reviews: 4, findings: { open: 2, resolved: 0, recurrences: 1 } });
    expect(s.coverage).toHaveLength(1);
    expect(s.coverage[0].to).toBeNull();
  });

  it("deletes memory but keeps the on/off journal", async () => {
    await deleteMemory(db, "r1");
    const s = await memoryStatus(db, "r1");
    expect(s).toMatchObject({ enabled: true, reviews: 0, findings: { open: 0, resolved: 0, recurrences: 0 } });
    expect(s.coverage).toHaveLength(1);
  });
});
