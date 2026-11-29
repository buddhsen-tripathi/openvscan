import * as schema from "@openvscan/db";
import {
  claimNextExtraction,
  finishImport,
  importPlan,
  importSteps,
  listMemoryItems,
  type MemoryDb,
  memoryStatus,
  queueLearnBacklog,
  queueOnMerge,
  setAutoLearn,
  setMemoryEnabled,
} from "@openvscan/memory";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryTestDb } from "./memory-fixture";

let t: Awaited<ReturnType<typeof memoryTestDb>>;
let db: MemoryDb;

beforeAll(async () => {
  t = await memoryTestDb();
  db = t.db;
}, 60_000);

afterAll(async () => {
  await t?.proxy.dispose();
});

const fp = (f: string) =>
  db.query.memoryFinding.findFirst({ where: eq(schema.memoryFinding.fingerprint, f) });

describe("importing past reviews", () => {
  it("replays reviews and merges in order, so a fix that came back is a recurrence", async () => {
    // Before memory existed: #48 introduced and then fixed the SQL injection, and merged.
    await t.addPr("pr1", 48, "a2", "merged");
    await t.addRun("a1", { headSha: "a1", pr: "pr1", findings: [{ inDiff: true, ruleId: "sqli", cwe: "CWE-89" }] });
    await t.addRun("a2", { headSha: "a2", pr: "pr1", findings: [] });
    await db.update(schema.pullRequest).set({ closedAt: t.tick(), mergeCommitSha: "m48" }).where(eq(schema.pullRequest.id, "pr1"));
    // Then #51 brought it back, still open.
    await t.addPr("pr2", 51, "b1");
    await t.addRun("b1", { headSha: "b1", pr: "pr2", findings: [{ inDiff: true, ruleId: "sqli", cwe: "CWE-89" }] });

    const { revision } = await setMemoryEnabled(db, { repositoryId: "r1", enabled: true, actorId: "u1" });
    expect((await memoryStatus(db, "r1")).importing).toBe(true);

    const plan = await importPlan(db, "r1");
    expect(plan.steps.map((s) => (s.kind === "review" ? s.runId : `close:${s.pullRequestId}`))).toEqual([
      "a1",
      "a2",
      "close:pr1",
      "b1",
    ]);
    const r = await importSteps(db, "r1", plan.steps);
    expect(r).toEqual({ reviews: 3, merges: 1, stopped: false });
    await finishImport(db, "r1", { from: plan.from, to: plan.to, reviews: r.reviews, merges: r.merges, truncated: false }, String(revision));

    expect(await fp("fp-sqli")).toMatchObject({ status: "open", recurrences: 1, introducedPrNumber: 48, prNumbers: [48, 51] });
    const items = await listMemoryItems(db, "r1");
    // The same finding coming back is a recurrence, not a pattern (that needs two findings).
    expect(items.map((i) => i.type)).toEqual(["remediation"]);
    const s = await memoryStatus(db, "r1");
    expect(s.importing).toBe(false);
    expect(s.imported).toMatchObject({ reviews: 3, merges: 1 });
  });

  it("changes nothing when replayed again", async () => {
    const plan = await importPlan(db, "r1");
    expect(await importSteps(db, "r1", plan.steps)).toEqual({ reviews: 0, merges: 0, stopped: false });
    expect(await fp("fp-sqli")).toMatchObject({ recurrences: 1, runCount: 2 });
  });
});

describe("learning queue", () => {
  beforeAll(async () => {
    await db.update(schema.repository).set({ agent: "claude" }).where(eq(schema.repository.id, "r1"));
    await db.insert(schema.agentCredential).values({
      id: "c1",
      userId: "u1",
      kind: "anthropic_api_key",
      provider: "claude",
      ciphertext: "x",
      iv: "x",
      hint: "sk-…",
    });
    await t.addPr("pr3", 60, "c1", "merged");
    await t.addRun("c1", { headSha: "c1", pr: "pr3", findings: [] });
  });

  it("queues the backlog and runs one extraction at a time", async () => {
    const queued = await queueLearnBacklog(db, { repositoryId: "r1", actorId: "u1", agent: "claude", agentModel: null, limit: 50 });
    expect(queued).toBe(2); // #48 and #60; #51 isn't merged
    const first = await claimNextExtraction(db, "r1");
    expect(first).not.toBeNull();
    expect(await claimNextExtraction(db, "r1")).toBeNull();
    await db.update(schema.memoryExtraction).set({ status: "completed" }).where(eq(schema.memoryExtraction.id, first!.id));
    const second = await claimNextExtraction(db, "r1");
    expect(second && second.id !== first!.id).toBe(true);
  });

  it("fails an extraction that stopped reporting, freeing the queue", async () => {
    const later = new Date(Date.now() + 31 * 60 * 1000);
    expect(await claimNextExtraction(db, "r1", later)).toBeNull();
    const stuck = await db.query.memoryExtraction.findMany({
      where: and(eq(schema.memoryExtraction.repositoryId, "r1"), eq(schema.memoryExtraction.status, "failed")),
    });
    expect(stuck).toHaveLength(1);
  });

  it("queues a merge only with automatic learning on", async () => {
    await db.delete(schema.memoryExtraction);
    expect(await queueOnMerge(db, "pr3")).toBeNull();
    const { revision } = await memoryStatus(db, "r1");
    await setAutoLearn(db, { repositoryId: "r1", autoLearn: true, expectedRevision: revision });
    expect(await queueOnMerge(db, "pr3")).toEqual({ repositoryId: "r1" });
    expect(await queueOnMerge(db, "pr3")).toBeNull(); // already queued
    expect((await memoryStatus(db, "r1")).autoLearn).toBe(true);
  });
});
