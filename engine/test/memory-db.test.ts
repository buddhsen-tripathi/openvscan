import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { drizzle } from "drizzle-orm/d1";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";

/**
 * Repository memory against a real (local, in-memory) D1 with every
 * migration applied: the upserts lean on SQLite specifics (`excluded.*`,
 * JSON functions, a conditional DO UPDATE) that only a database can check.
 */

type Proxy = Awaited<ReturnType<typeof getPlatformProxy<{ DB: D1Database }>>>;
let proxy: Proxy;
let db: MemoryDb;

const MIGRATIONS = join(__dirname, "../../packages/db/migrations");

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "ovs-memory-"));
  const config = join(dir, "wrangler.jsonc");
  writeFileSync(
    config,
    JSON.stringify({
      name: "memory-test",
      compatibility_date: "2026-11-01",
      d1_databases: [{ binding: "DB", database_name: "test", database_id: "test" }],
    }),
  );
  proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath: config, persist: false });
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    const sql = readFileSync(join(MIGRATIONS, file), "utf8");
    for (const stmt of sql.split("--> statement-breakpoint")) {
      if (stmt.trim()) await proxy.env.DB.prepare(stmt).run();
    }
  }
  db = drizzle(proxy.env.DB, { schema }) as unknown as MemoryDb;

  await db.insert(schema.user).values({ id: "u1", email: "u1@example.test", name: "U" });
  await db.insert(schema.githubInstallation).values({
    id: "i1",
    userId: "u1",
    installationId: "1",
    accountLogin: "acme",
    accountType: "Organization",
  });
  await db.insert(schema.repository).values({
    id: "r1",
    userId: "u1",
    installationId: "i1",
    githubRepoId: "100",
    owner: "acme",
    name: "app",
    fullName: "acme/app",
  });
  await db.insert(schema.pullRequest).values({
    id: "pr1",
    repositoryId: "r1",
    number: 48,
    title: "Fix tenant check",
    author: "dev",
    url: "https://github.com/acme/app/pull/48",
    state: "open",
    headRef: "fix",
    headSha: "head2",
    baseRef: "main",
    baseSha: "base",
    headRepoFullName: "acme/app",
  });
}, 60_000);

afterAll(async () => {
  await proxy?.dispose();
});

let clock = Date.UTC(2026, 10, 1) / 1000;
const tick = () => new Date((clock += 60) * 1000);

async function addRun(id: string, opts: { headSha: string; pr?: string | null; findings: Partial<typeof schema.finding.$inferInsert>[] }) {
  const at = tick();
  await db.insert(schema.run).values({
    id,
    repositoryId: "r1",
    pullRequestId: opts.pr === undefined ? "pr1" : opts.pr,
    trigger: "pull_request",
    status: "completed",
    phase: "done",
    conclusion: "pass",
    headRef: "fix",
    headSha: opts.headSha,
    scanners: ["opengrep", "gitleaks"],
    failOn: "high",
    scannerStats: { opengrep: { status: "ok", findings: 1 }, gitleaks: { status: "ok", findings: 0 } },
    createdAt: at,
    completedAt: at,
  });
  for (const [i, f] of opts.findings.entries()) {
    await db.insert(schema.finding).values({
      id: `${id}-f${i}`,
      runId: id,
      source: "opengrep",
      title: "SQL injection",
      description: "d",
      severity: "high",
      filePath: "src/orders.ts",
      fingerprint: "fp-sqli",
      ...f,
    });
  }
}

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
    ).toEqual({ recorded: true, findings: 1 });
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
