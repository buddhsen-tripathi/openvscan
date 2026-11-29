import * as schema from "@openvscan/db";
import {
  actOnFinding,
  actOnItem,
  addObservation,
  extractablePullRequests,
  listMemoryItems,
  MemoryExtractionError,
  MemoryInputError,
  MemoryItemConflictError,
  type MemoryDb,
  memoryStatus,
  recordPullRequestClosed,
  recordReview,
  requestExtraction,
  saveExtraction,
  setMemoryEnabled,
  deleteMemory,
  existingNotes,
  outdatedTargets,
} from "@openvscan/memory";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryTestDb } from "./memory-fixture";

let t: Awaited<ReturnType<typeof memoryTestDb>>;
let db: MemoryDb;

beforeAll(async () => {
  t = await memoryTestDb();
  db = t.db;
  await setMemoryEnabled(db, { repositoryId: "r1", enabled: true, actorId: "u1" });
}, 60_000);

afterAll(async () => {
  await t?.proxy.dispose();
});

const items = () => listMemoryItems(db, "r1");
const byType = async (type: string) => (await items()).filter((i) => i.type === type);

describe("observations the engine establishes", () => {
  it("notes a fix when a merged pull request removed a finding", async () => {
    await t.addPr("pr1", 48, "a2");
    await t.addRun("a1", { headSha: "a1", pr: "pr1", findings: [{ inDiff: true, ruleId: "sqli", cwe: "CWE-89" }] });
    await recordReview(db, "a1");
    await t.addRun("a2", { headSha: "a2", pr: "pr1", findings: [] });
    await recordReview(db, "a2");
    await db.update(schema.pullRequest).set({ state: "merged" }).where(eq(schema.pullRequest.id, "pr1"));
    const r = await recordPullRequestClosed(db, {
      pullRequestId: "pr1",
      merged: true,
      headSha: "a2",
      mergeCommitSha: "m48",
      closedAt: t.tick(),
      loadChangedFiles: async () => [{ path: "src/orders.ts", status: "modified", previousPath: null }],
    });
    expect(r).toEqual({ recorded: true, findings: 1, stale: 0 });

    const [fix] = await byType("remediation");
    expect(fix).toMatchObject({
      status: "verified",
      producer: "engine",
      confidence: "established",
      scopePaths: ["src/orders.ts"],
      tags: ["CWE-89", "sqli"],
    });
    expect(fix.statement).toBe('#48 fixed "SQL injection" (CWE-89) in src/orders.ts.');
    expect(fix.evidence.map((e) => e.kind).sort()).toEqual(["finding", "pull_request"]);
  });

  it("records the pull request that introduced a finding", async () => {
    const row = await db.query.memoryFinding.findFirst({ where: eq(schema.memoryFinding.fingerprint, "fp-sqli") });
    expect(row?.introducedPrNumber).toBe(48);
  });

  it("spots the same class of finding introduced again by another pull request", async () => {
    await t.addPr("pr2", 51, "b1");
    await t.addRun("b1", {
      headSha: "b1",
      pr: "pr2",
      findings: [{ inDiff: true, fingerprint: "fp-sqli-2", filePath: "src/invoices.ts", ruleId: "sqli", cwe: "CWE-89" }],
    });
    await recordReview(db, "b1");
    const [p] = await byType("recurring_pattern");
    expect(p).toMatchObject({ status: "verified", producer: "engine", scopePaths: ["src/**"], version: 1 });
    expect(p.statement).toContain("by 2 different pull requests (#48, #51)");
    // A retried step adds nothing.
    await recordReview(db, "b1");
    expect(await byType("recurring_pattern")).toHaveLength(1);
  });

  it("updates the pattern it owns when a third pull request joins", async () => {
    await t.addPr("pr3", 60, "c1");
    await t.addRun("c1", {
      headSha: "c1",
      pr: "pr3",
      findings: [{ inDiff: true, fingerprint: "fp-sqli-3", filePath: "src/users.ts", ruleId: "sqli", cwe: "CWE-89" }],
    });
    await recordReview(db, "c1");
    const [p] = await byType("recurring_pattern");
    expect(p.version).toBe(2);
    expect(p.statement).toContain("#48, #51, #60");
  });
});

describe("maintainer governance", () => {
  let id = "";

  it("adds a verified observation, refusing credentials and bad paths", async () => {
    await expect(
      addObservation(db, { repositoryId: "r1", actorId: "u1", type: "convention", statement: "Use key AKIAABCDEFGHIJKLMNOP" }),
    ).rejects.toBeInstanceOf(MemoryInputError);
    await expect(
      addObservation(db, { repositoryId: "r1", actorId: "u1", type: "convention", statement: "Scoped", scopePaths: ["../etc"] }),
    ).rejects.toBeInstanceOf(MemoryInputError);
    ({ id } = await addObservation(db, {
      repositoryId: "r1",
      actorId: "u1",
      type: "convention",
      statement: "Every query in src/api is scoped by tenantId through withTenant().",
      scopePaths: ["src/api/**"],
    }));
    const [obs] = await byType("convention");
    expect(obs).toMatchObject({ id, status: "verified", producer: "maintainer", version: 1, scopePaths: ["src/api/**"] });
    expect(obs.expiresAt).not.toBeNull();
  });

  it("corrects with a new version and refuses a stale edit", async () => {
    const r = await actOnItem(db, {
      repositoryId: "r1",
      itemId: id,
      action: "correct",
      actorId: "u1",
      expectedVersion: 1,
      expectedStatus: "verified",
      correction: { statement: "Every query in src/api is scoped by tenantId via withTenant() in src/api/db.ts." },
    });
    expect(r).toEqual({ status: "verified", version: 2 });
    await expect(
      actOnItem(db, { repositoryId: "r1", itemId: id, action: "archive", actorId: "u1", expectedVersion: 1, expectedStatus: "verified" }),
    ).rejects.toBeInstanceOf(MemoryItemConflictError);
    const versions = await db.query.memoryVersion.findMany({ where: eq(schema.memoryVersion.itemId, id) });
    expect(versions).toHaveLength(2);
  });

  it("archives and restores as a candidate, journaling each action", async () => {
    await actOnItem(db, { repositoryId: "r1", itemId: id, action: "archive", actorId: "u1", expectedVersion: 2, expectedStatus: "verified" });
    const r = await actOnItem(db, {
      repositoryId: "r1",
      itemId: id,
      action: "restore",
      actorId: "u1",
      expectedVersion: 2,
      expectedStatus: "archived",
    });
    expect(r.status).toBe("candidate");
    await expect(
      actOnItem(db, { repositoryId: "r1", itemId: id, action: "revalidate", actorId: "u1", expectedVersion: 2, expectedStatus: "candidate" }),
    ).rejects.toBeInstanceOf(MemoryInputError);
    const feedback = await db.query.memoryFeedback.findMany({ where: eq(schema.memoryFeedback.targetId, id) });
    expect(feedback.map((f) => f.action)).toEqual(["correct", "archive", "restore"]);
  });

  it("goes stale when a merge removes a file it cites", async () => {
    await actOnItem(db, { repositoryId: "r1", itemId: id, action: "confirm", actorId: "u1", expectedVersion: 2, expectedStatus: "candidate" });
    await db.insert(schema.memoryEvidence).values({ id: "ev1", itemId: id, version: 2, kind: "file", path: "src/api/db.ts" });
    await t.addPr("pr4", 70, "d1", "merged");
    await t.addRun("d1", { headSha: "d1", pr: "pr4", findings: [] });
    await recordReview(db, "d1");
    const r = await recordPullRequestClosed(db, {
      pullRequestId: "pr4",
      merged: true,
      headSha: "d1",
      mergeCommitSha: "m70",
      closedAt: t.tick(),
      loadChangedFiles: async (runId) =>
        runId === "d1" ? [{ path: "src/api/database.ts", status: "renamed", previousPath: "src/api/db.ts" }] : null,
    });
    expect(r.stale).toBe(1);
    const [obs] = await byType("convention");
    expect(obs.status).toBe("stale");
    expect(obs.evidence.find((e) => e.relation === "contradicts")).toMatchObject({
      prNumber: 70,
      note: "Renamed src/api/db.ts to src/api/database.ts",
    });
  });

  it("deletes an item but keeps the audit trail without its reason", async () => {
    await actOnItem(db, {
      repositoryId: "r1",
      itemId: id,
      action: "delete",
      actorId: "u1",
      expectedVersion: 2,
      expectedStatus: "stale",
      reason: "obsolete",
    });
    expect(await byType("convention")).toHaveLength(0);
    const last = (await db.query.memoryFeedback.findMany({ where: eq(schema.memoryFeedback.targetId, id) })).at(-1);
    expect(last).toMatchObject({ action: "delete", reason: null });
  });

  it("records a verdict on a finding and accepts a fix", async () => {
    const row = await db.query.memoryFinding.findFirst({ where: eq(schema.memoryFinding.fingerprint, "fp-sqli-2") });
    await actOnFinding(db, { repositoryId: "r1", findingId: row!.id, action: "false_positive", actorId: "u1" });
    await actOnFinding(db, { repositoryId: "r1", findingId: row!.id, action: "accept_fix", actorId: "u1" });
    expect(await db.query.memoryFinding.findFirst({ where: eq(schema.memoryFinding.id, row!.id) })).toMatchObject({
      humanVerdict: "false_positive",
      status: "resolved",
      resolution: "maintainer_confirmed",
    });
    await expect(
      actOnFinding(db, { repositoryId: "r1", findingId: row!.id, action: "accept_fix", actorId: "u1" }),
    ).rejects.toBeInstanceOf(MemoryInputError);
  });
});

describe("extraction bookkeeping", () => {
  it("only queues merged pull requests with a review of the merged head", async () => {
    const base = { repositoryId: "r1", actorId: "u1", agent: "claude" as const, agentModel: null };
    await expect(requestExtraction(db, { ...base, pullRequestId: "pr2" })).rejects.toThrow("Only merged");
    const list = await extractablePullRequests(db, "r1");
    expect(list.map((p) => [p.number, p.reviewed])).toEqual(expect.arrayContaining([[48, true], [70, true]]));

    const { id, attempt } = await requestExtraction(db, { ...base, pullRequestId: "pr4" });
    expect(attempt).toBe(1);
    await expect(requestExtraction(db, { ...base, pullRequestId: "pr4" })).rejects.toBeInstanceOf(MemoryExtractionError);
    await db.update(schema.memoryExtraction).set({ status: "failed" }).where(eq(schema.memoryExtraction.id, id));
    expect(await requestExtraction(db, { ...base, pullRequestId: "pr4" })).toEqual({ id, attempt: 2 });
    // A third try is the last.
    await db.update(schema.memoryExtraction).set({ status: "failed" }).where(eq(schema.memoryExtraction.id, id));
    expect(await requestExtraction(db, { ...base, pullRequestId: "pr4" })).toEqual({ id, attempt: 3 });
    await db.update(schema.memoryExtraction).set({ status: "failed" }).where(eq(schema.memoryExtraction.id, id));
    await expect(requestExtraction(db, { ...base, pullRequestId: "pr4" })).rejects.toThrow("after 3 tries");
    await db.update(schema.memoryExtraction).set({ status: "running", attempt: 3 }).where(eq(schema.memoryExtraction.id, id));

    const candidate = {
      type: "architecture" as const,
      statement: "Payments go through src/billing/gateway.ts, which signs every request.",
      rationale: null,
      scopePaths: ["src/billing/**"],
      evidence: [{ path: "src/billing/gateway.ts", startLine: 10, endLine: 20 }],
      dedupeKey: "observation:payments go through",
    };
    await saveExtraction(db, { id, repositoryId: "r1", prNumber: 70, headSha: "d1", accepted: [candidate], rejected: ["#2: contains a link"] });
    // Saving again (a retried step) doesn't duplicate.
    await saveExtraction(db, { id, repositoryId: "r1", prNumber: 70, headSha: "d1", accepted: [candidate], rejected: [] });
    const [c] = await byType("architecture");
    expect(c).toMatchObject({ status: "candidate", producer: "agent", confidence: "likely" });
    expect(await byType("architecture")).toHaveLength(1);
    const x = await db.query.memoryExtraction.findFirst({ where: eq(schema.memoryExtraction.id, id) });
    expect(x).toMatchObject({ status: "completed", candidates: 1 });
  });

  it("shows the next extraction what memory holds, and lets it flag notes out of date", async () => {
    await addObservation(db, {
      repositoryId: "r1",
      actorId: "u1",
      type: "convention",
      statement: "Every billing route checks the account owner in requireOwner().",
    });
    const notes = await existingNotes(db, "r1");
    // Only conventions and architecture notes: the engine's own fixes and patterns aren't listed.
    expect(notes.every((n) => n.type === "convention" || n.type === "architecture")).toBe(true);
    expect(notes.map((n) => n.ref)).toEqual(notes.map((_, i) => `n${i + 1}`));
    const candidate = notes.find((n) => n.status === "candidate");
    const verified = notes.find((n) => n.status === "verified");
    expect(candidate && verified).toBeTruthy();
    if (!candidate || !verified) return;

    // Unknown or other repositories' ids are dropped.
    const targets = await outdatedTargets(db, "r1", [candidate.itemId, verified.itemId, "nope"]);
    expect(targets).toHaveLength(2);
    expect(await outdatedTargets(db, "r2", [verified.itemId])).toEqual([]);

    const id = "no-such-extraction";
    const save = () =>
      saveExtraction(db, { id, repositoryId: "r1", prNumber: 71, headSha: "e1", accepted: [], rejected: [], outdated: targets });
    await save();
    await save(); // a retried step adds nothing

    const after = await items();
    const v = after.find((i) => i.id === verified.itemId);
    const c = after.find((i) => i.id === candidate.itemId);
    // A verified note goes stale (out of reviews) until a maintainer looks; a candidate stays one.
    expect(v?.status).toBe("stale");
    expect(c?.status).toBe("candidate");
    for (const item of [v, c]) {
      const contra = item?.evidence.filter((e) => e.relation === "contradicts") ?? [];
      expect(contra).toHaveLength(1);
      expect(contra[0]).toMatchObject({ prNumber: 71 });
      expect(contra[0].note).toContain("#71");
    }
  });

  it("counts items in the status and clears everything on delete", async () => {
    const s = await memoryStatus(db, "r1");
    expect(s.items).toMatchObject({ candidate: 1, verified: 2, stale: 1 });
    await deleteMemory(db, "r1", "u1");
    expect((await memoryStatus(db, "r1")).items).toEqual({ candidate: 0, verified: 0, stale: 0, archived: 0 });
    expect(await db.query.memoryFeedback.findMany()).toHaveLength(0);
    const cleared = await db.query.memoryEvent.findMany({ where: eq(schema.memoryEvent.type, "memory_cleared") });
    expect(cleared).toHaveLength(1);
  });
});
