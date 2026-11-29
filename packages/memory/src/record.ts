import { MEMORY_PR_LIST_LIMIT } from "@openvscan/core";
import * as schema from "@openvscan/db";
import { chunk } from "@openvscan/db";
import { and, asc, count, desc, eq, inArray, lte, ne, notInArray, sql, sum } from "drizzle-orm";
import { type MemoryDb, runBatch, type Statement } from "./db";
import { recordPatterns, remediationStatements, staleStatements, sweepStatements } from "./items";
import { type ChangedFile, collapseRunFindings, coveragePeriods, fixedByMerge, removedPaths, type RunFinding } from "./logic";

/**
 * Writes to repository memory. Every function here is idempotent: workflow
 * steps are retried and webhooks redelivered, and each logical event lands
 * once (the journal's unique `idempotency_key`). None of it may break a
 * review, so callers catch and log what these throw.
 */

const mf = schema.memoryFinding;

export async function isMemoryEnabled(db: MemoryDb, repositoryId: string): Promise<boolean> {
  const row = await db.query.memorySettings.findFirst({
    where: eq(schema.memorySettings.repositoryId, repositoryId),
    columns: { enabled: true },
  });
  return Boolean(row?.enabled);
}

async function eventExists(db: MemoryDb, repositoryId: string, key: string): Promise<boolean> {
  const row = await db.query.memoryEvent.findFirst({
    where: and(eq(schema.memoryEvent.repositoryId, repositoryId), eq(schema.memoryEvent.idempotencyKey, key)),
    columns: { id: true },
  });
  return Boolean(row);
}

function eventInsert(db: MemoryDb, values: Omit<typeof schema.memoryEvent.$inferInsert, "id">) {
  return db
    .insert(schema.memoryEvent)
    .values({ id: crypto.randomUUID(), ...values })
    .onConflictDoNothing();
}

/* ------------------------------- Settings -------------------------------- */

export class MemoryConflictError extends Error {
  constructor() {
    super("The memory settings changed in the meantime. Reload and try again.");
    this.name = "MemoryConflictError";
  }
}

/**
 * Turn memory on or off. `expectedRevision` makes it a compare-and-set, so
 * two maintainers changing it at once can't silently overwrite each other.
 */
export async function setMemoryEnabled(
  db: MemoryDb,
  input: { repositoryId: string; enabled: boolean; actorId: string; expectedRevision?: number },
): Promise<{ enabled: boolean; revision: number }> {
  const s = schema.memorySettings;
  const current = await db.query.memorySettings.findFirst({ where: eq(s.repositoryId, input.repositoryId) });
  const revision = current?.revision ?? 0;
  if (input.expectedRevision !== undefined && input.expectedRevision !== revision) {
    throw new MemoryConflictError();
  }
  if ((current?.enabled ?? false) === input.enabled) return { enabled: input.enabled, revision };

  const next = revision + 1;
  const now = new Date();
  await db.batch([
    db
      .insert(s)
      .values({ repositoryId: input.repositoryId, enabled: input.enabled, revision: next })
      .onConflictDoUpdate({
        target: s.repositoryId,
        set: { enabled: input.enabled, revision: next, updatedAt: now },
        setWhere: eq(s.revision, revision),
      }),
    eventInsert(db, {
      repositoryId: input.repositoryId,
      type: input.enabled ? "memory_enabled" : "memory_disabled",
      sourceId: input.actorId,
      actorId: input.actorId,
      observedAt: now,
      idempotencyKey: `settings:${next}`,
    }),
  ]);
  const after = await db.query.memorySettings.findFirst({ where: eq(s.repositoryId, input.repositoryId) });
  if (after?.revision !== next || after.enabled !== input.enabled) throw new MemoryConflictError();
  return { enabled: after.enabled, revision: after.revision };
}

/**
 * Turn automatic learning from merged pull requests on or off. The same
 * compare-and-set revision as the main switch.
 */
export async function setAutoLearn(
  db: MemoryDb,
  input: { repositoryId: string; autoLearn: boolean; expectedRevision: number },
): Promise<{ autoLearn: boolean; revision: number }> {
  const s = schema.memorySettings;
  const current = await db.query.memorySettings.findFirst({ where: eq(s.repositoryId, input.repositoryId) });
  if (!current?.enabled) throw new MemoryConflictError();
  if (current.revision !== input.expectedRevision) throw new MemoryConflictError();
  const next = current.revision + 1;
  const changed = await db
    .update(s)
    .set({ autoLearn: input.autoLearn, revision: next, updatedAt: new Date() })
    .where(and(eq(s.repositoryId, input.repositoryId), eq(s.revision, current.revision)))
    .returning({ revision: s.revision });
  if (!changed.length) throw new MemoryConflictError();
  return { autoLearn: input.autoLearn, revision: next };
}

/* -------------------------------- Reviews -------------------------------- */

/** The upsert for one finding: insert it, or fold this run into its history. */
function findingUpsert(
  db: MemoryDb,
  repositoryId: string,
  run: { id: string; seenAt: Date; prNumber: number | null },
  f: RunFinding,
) {
  // SET expressions read the row as it was before the update.
  const newer = sql`excluded.last_seen_at >= ${mf.lastSeenAt}`;
  const pick = (col: typeof mf.title | typeof mf.ruleId | typeof mf.cwe | typeof mf.filePath | typeof mf.severity, name: string) =>
    sql`CASE WHEN ${newer} THEN excluded.${sql.raw(name)} ELSE ${col} END`;
  const reopens = sql`(${newer} AND ${mf.status} = 'resolved' AND excluded.last_seen_at > coalesce(${mf.resolvedAt}, 0))`;
  const pr = run.prNumber;
  const prNumbers =
    pr === null
      ? sql`${mf.prNumbers}`
      : sql`CASE WHEN EXISTS (SELECT 1 FROM json_each(${mf.prNumbers}) WHERE value = ${pr}) THEN ${mf.prNumbers}
          ELSE json_insert(CASE WHEN json_array_length(${mf.prNumbers}) >= ${MEMORY_PR_LIST_LIMIT}
            THEN json_remove(${mf.prNumbers}, '$[0]') ELSE ${mf.prNumbers} END, '$[#]', ${pr}) END`;

  return db
    .insert(mf)
    .values({
      id: crypto.randomUUID(),
      repositoryId,
      fingerprint: f.fingerprint,
      source: f.source,
      ruleId: f.ruleId,
      cwe: f.cwe,
      title: f.title.slice(0, 300),
      severity: f.severity,
      filePath: f.filePath,
      aiVerdict: f.aiVerdict,
      seenInDiff: f.inDiff,
      firstSeenAt: run.seenAt,
      lastSeenAt: run.seenAt,
      firstRunId: run.id,
      lastRunId: run.id,
      prNumbers: pr === null ? [] : [pr],
      // Sitting on lines a pull request changed: that pull request introduced it.
      introducedPrNumber: f.inDiff ? pr : null,
    })
    .onConflictDoUpdate({
      target: [mf.repositoryId, mf.fingerprint],
      set: {
        title: pick(mf.title, "title"),
        ruleId: pick(mf.ruleId, "rule_id"),
        cwe: pick(mf.cwe, "cwe"),
        filePath: pick(mf.filePath, "file_path"),
        severity: pick(mf.severity, "severity"),
        aiVerdict: sql`CASE WHEN ${newer} THEN coalesce(excluded.ai_verdict, ${mf.aiVerdict}) ELSE ${mf.aiVerdict} END`,
        seenInDiff: sql`${mf.seenInDiff} OR excluded.seen_in_diff`,
        firstSeenAt: sql`min(${mf.firstSeenAt}, excluded.first_seen_at)`,
        lastSeenAt: sql`max(${mf.lastSeenAt}, excluded.last_seen_at)`,
        lastRunId: sql`CASE WHEN ${newer} THEN excluded.last_run_id ELSE ${mf.lastRunId} END`,
        runCount: sql`${mf.runCount} + 1`,
        prNumbers,
        introducedPrNumber: sql`coalesce(${mf.introducedPrNumber}, excluded.introduced_pr_number)`,
        status: sql`CASE WHEN ${reopens} THEN 'open' ELSE ${mf.status} END`,
        recurrences: sql`${mf.recurrences} + CASE WHEN ${reopens} THEN 1 ELSE 0 END`,
        updatedAt: new Date(),
      },
      // The same run again (a retried step) changes nothing.
      setWhere: sql`${mf.lastRunId} <> excluded.last_run_id`,
    });
}

export type RecordResult = { recorded: true; findings: number } | { recorded: false; reason: string };

/**
 * Fold a completed review into its repository's memory: one journal event,
 * and each distinct finding into `memory_finding`. Scanner-only runs count
 * the same as runs with an AI review.
 */
export async function recordReview(
  db: MemoryDb,
  runId: string,
  opts: { patterns?: boolean } = {},
): Promise<RecordResult> {
  const patterns = opts.patterns ?? true;
  const run = await db.query.run.findFirst({
    where: eq(schema.run.id, runId),
    columns: {
      id: true,
      repositoryId: true,
      status: true,
      trigger: true,
      conclusion: true,
      headSha: true,
      headRef: true,
      counts: true,
      scannerStats: true,
      agent: true,
      aiError: true,
      createdAt: true,
      completedAt: true,
    },
    with: { pullRequest: { columns: { number: true } } },
  });
  if (!run) return { recorded: false, reason: "run not found" };
  if (run.status !== "completed") return { recorded: false, reason: `run is ${run.status}` };
  if (!(await isMemoryEnabled(db, run.repositoryId))) return { recorded: false, reason: "memory is off" };
  const key = `review:${run.id}`;
  if (await eventExists(db, run.repositoryId, key)) {
    // A retry after the batch landed: the patterns may not have.
    if (patterns) await recordPatterns(db, run.repositoryId);
    return { recorded: false, reason: "already recorded" };
  }

  const rows = await db
    .select({
      fingerprint: schema.finding.fingerprint,
      source: schema.finding.source,
      ruleId: schema.finding.ruleId,
      cwe: schema.finding.cwe,
      title: schema.finding.title,
      severity: schema.finding.severity,
      filePath: schema.finding.filePath,
      inDiff: schema.finding.inDiff,
      aiVerdict: schema.finding.aiVerdict,
    })
    .from(schema.finding)
    .where(eq(schema.finding.runId, run.id));
  const findings = collapseRunFindings(rows);
  const seenAt = run.completedAt ?? run.createdAt;
  const prNumber = run.pullRequest?.number ?? null;

  const ran = Object.entries(run.scannerStats ?? {})
    .filter(([, s]) => s.status === "ok")
    .map(([name]) => name);
  const statements: Statement[] = [
    eventInsert(db, {
      repositoryId: run.repositoryId,
      type: "review_completed",
      sourceId: run.id,
      prNumber,
      commitSha: run.headSha,
      data: {
        trigger: run.trigger,
        conclusion: run.conclusion,
        ref: run.headRef,
        counts: run.counts,
        scanners: ran,
        ai: run.agent ? (run.aiError ? "failed" : "ok") : "off",
        findings: findings.length,
        // More distinct findings than one review may add (MEMORY_FINDINGS_PER_RUN).
        truncated: new Set(rows.map((r) => r.fingerprint)).size > findings.length,
      },
      observedAt: seenAt,
      idempotencyKey: key,
    }),
    ...findings.map((f) => findingUpsert(db, run.repositoryId, { id: run.id, seenAt, prNumber }, f)),
    ...sweepStatements(db, run.repositoryId, new Date()),
  ];
  // One batch is one transaction: the event and the findings land together.
  await runBatch(db, statements);
  // Derived from the history just written; idempotent, so safe to redo.
  if (patterns) await recordPatterns(db, run.repositoryId);
  return { recorded: true, findings: findings.length };
}

/* ----------------------------- Pull requests ----------------------------- */

/**
 * A pull request was closed. Journal it, and when it merged:
 * - mark the findings its reviews established as fixed (see `fixedByMerge`)
 *   and note each fix as an observation;
 * - turn stale the verified observations citing files it removed or renamed
 *   (`loadChangedFiles` reads the final review's `files.json`).
 */
export async function recordPullRequestClosed(
  db: MemoryDb,
  input: {
    pullRequestId: string;
    merged: boolean;
    headSha: string;
    mergeCommitSha: string | null;
    closedAt: Date;
    loadChangedFiles?: (runId: string) => Promise<readonly ChangedFile[] | null>;
  },
): Promise<RecordResult & { stale?: number }> {
  const pr = await db.query.pullRequest.findFirst({
    where: eq(schema.pullRequest.id, input.pullRequestId),
    columns: { id: true, repositoryId: true, number: true },
  });
  if (!pr) return { recorded: false, reason: "pull request not found" };
  if (!(await isMemoryEnabled(db, pr.repositoryId))) return { recorded: false, reason: "memory is off" };
  const key = `${input.merged ? "pr_merged" : "pr_closed"}:${pr.id}:${input.headSha}`;
  if (await eventExists(db, pr.repositoryId, key)) return { recorded: false, reason: "already recorded" };

  const runs = await db
    .select({
      id: schema.run.id,
      headSha: schema.run.headSha,
      scannerStats: schema.run.scannerStats,
      ignorePaths: schema.run.ignorePaths,
      completedAt: schema.run.completedAt,
      createdAt: schema.run.createdAt,
    })
    .from(schema.run)
    .where(and(eq(schema.run.pullRequestId, pr.id), eq(schema.run.status, "completed")))
    .orderBy(asc(schema.run.createdAt));
  const final = runs.at(-1);

  let fixed: string[] = [];
  let note: string | null = null;
  if (input.merged && !final) note = "No completed review of this pull request";
  else if (input.merged && final && final.headSha !== input.headSha) note = "The merged commit wasn't reviewed";
  else if (input.merged && final && runs.length > 1) {
    const earlier = await db
      .selectDistinct({
        fingerprint: schema.finding.fingerprint,
        source: schema.finding.source,
        filePath: schema.finding.filePath,
      })
      .from(schema.finding)
      .where(
        inArray(
          schema.finding.runId,
          db
            .select({ id: schema.run.id })
            .from(schema.run)
            .where(
              and(
                eq(schema.run.pullRequestId, pr.id),
                eq(schema.run.status, "completed"),
                ne(schema.run.id, final.id),
              ),
            ),
        ),
      );
    const latest = await db
      .select({ fingerprint: schema.finding.fingerprint })
      .from(schema.finding)
      .where(eq(schema.finding.runId, final.id));
    fixed = fixedByMerge(earlier, {
      fingerprints: new Set(latest.map((r) => r.fingerprint)),
      scannerStats: final.scannerStats,
      ignorePaths: final.ignorePaths,
    });
  }

  const finalAt = final ? (final.completedAt ?? final.createdAt) : input.closedAt;
  const commitSha = input.mergeCommitSha ?? input.headSha;
  // Still open, and not reported again by a later review elsewhere.
  const resolving: (typeof mf.$inferSelect)[] = [];
  for (const fps of chunk(fixed, 90)) {
    resolving.push(
      ...(await db
        .select()
        .from(mf)
        .where(
          and(eq(mf.repositoryId, pr.repositoryId), inArray(mf.fingerprint, fps), eq(mf.status, "open"), lte(mf.lastSeenAt, finalAt)),
        )),
    );
  }
  const merge = { number: pr.number, commitSha, at: input.closedAt };
  const changed =
    input.merged && final && final.headSha === input.headSha && input.loadChangedFiles
      ? await input.loadChangedFiles(final.id).catch(() => null)
      : null;
  const stale = await staleStatements(db, pr.repositoryId, removedPaths(changed ?? []), merge);

  const statements: Statement[] = [
    eventInsert(db, {
      repositoryId: pr.repositoryId,
      type: input.merged ? "pr_merged" : "pr_closed",
      sourceId: pr.id,
      prNumber: pr.number,
      commitSha,
      data: {
        headSha: input.headSha,
        reviews: runs.length,
        fixed: resolving.length,
        stale: stale.items,
        ...(note ? { note } : {}),
      },
      observedAt: input.closedAt,
      idempotencyKey: key,
    }),
    ...chunk(
      resolving.map((r) => r.id),
      90,
    ).map((ids) =>
      db
        .update(mf)
        .set({
          status: "resolved",
          resolution: "fixed_in_pr",
          resolvedAt: input.closedAt,
          resolvedPrNumber: pr.number,
          resolvedCommitSha: commitSha,
          updatedAt: new Date(),
        })
        .where(and(inArray(mf.id, ids), eq(mf.status, "open"), lte(mf.lastSeenAt, finalAt))),
    ),
    ...(await remediationStatements(db, pr.repositoryId, resolving, merge)),
    ...stale.statements,
  ];
  await runBatch(db, statements);
  return { recorded: true, findings: resolving.length, stale: stale.items };
}

/* -------------------------------- Status --------------------------------- */

/** How long after turning memory on the dashboard waits for the import. */
const IMPORT_WINDOW_MS = 30 * 60 * 1000;

export interface ImportSummary {
  /** Start of the imported window (ISO), and its end: when memory was turned on. */
  from: string;
  to: string;
  reviews: number;
  merges: number;
  /** More reviews than one import takes (MEMORY_LIMITS.importReviews). */
  truncated: boolean;
}

export async function memoryStatus(db: MemoryDb, repositoryId: string) {
  const [settings, toggles, findingCounts, reviewCount, itemCounts] = await Promise.all([
    db.query.memorySettings.findFirst({ where: eq(schema.memorySettings.repositoryId, repositoryId) }),
    db
      .select({ type: schema.memoryEvent.type, observedAt: schema.memoryEvent.observedAt })
      .from(schema.memoryEvent)
      .where(
        and(
          eq(schema.memoryEvent.repositoryId, repositoryId),
          inArray(schema.memoryEvent.type, ["memory_enabled", "memory_disabled"]),
        ),
      ),
    db
      .select({ status: mf.status, n: count(), recurrences: sum(mf.recurrences) })
      .from(mf)
      .where(eq(mf.repositoryId, repositoryId))
      .groupBy(mf.status),
    db
      .select({ n: count() })
      .from(schema.memoryEvent)
      .where(and(eq(schema.memoryEvent.repositoryId, repositoryId), eq(schema.memoryEvent.type, "review_completed"))),
    db
      .select({ status: schema.memoryItem.status, n: count() })
      .from(schema.memoryItem)
      .where(eq(schema.memoryItem.repositoryId, repositoryId))
      .groupBy(schema.memoryItem.status),
  ]);
  const items = Object.fromEntries(itemCounts.map((r) => [r.status, r.n]));
  const latest = (type: "memory_imported" | "memory_enabled" | "memory_cleared") =>
    db.query.memoryEvent.findFirst({
      where: and(eq(schema.memoryEvent.repositoryId, repositoryId), eq(schema.memoryEvent.type, type)),
      orderBy: desc(schema.memoryEvent.observedAt),
      columns: { data: true, observedAt: true },
    });
  const [imported, enabledAt, clearedAt] = await Promise.all([
    latest("memory_imported"),
    latest("memory_enabled"),
    latest("memory_cleared"),
  ]);
  const since = enabledAt?.observedAt.getTime() ?? 0;
  // Turned on recently, not imported since, not wiped since: the import is running.
  const importing =
    Boolean(settings?.enabled) &&
    Date.now() - since < IMPORT_WINDOW_MS &&
    (imported?.observedAt.getTime() ?? 0) < since &&
    (clearedAt?.observedAt.getTime() ?? 0) < since;
  const byStatus = Object.fromEntries(findingCounts.map((r) => [r.status, r]));
  return {
    enabled: Boolean(settings?.enabled),
    autoLearn: Boolean(settings?.enabled && settings.autoLearn),
    revision: settings?.revision ?? 0,
    /** The last import of past reviews, when memory was turned on. */
    imported: (imported?.data ?? null) as ImportSummary | null,
    importing,
    coverage: coveragePeriods(toggles as { type: "memory_enabled" | "memory_disabled"; observedAt: Date }[]),
    reviews: reviewCount[0]?.n ?? 0,
    findings: {
      open: byStatus.open?.n ?? 0,
      resolved: byStatus.resolved?.n ?? 0,
      recurrences: findingCounts.reduce((a, r) => a + Number(r.recurrences ?? 0), 0),
    },
    items: {
      candidate: items.candidate ?? 0,
      verified: items.verified ?? 0,
      stale: items.stale ?? 0,
      archived: (items.archived ?? 0) + (items.rejected ?? 0),
    },
  };
}

/** Journal entries a wipe keeps, so coverage and the wipe itself stay explainable. */
const KEPT_ON_DELETE = ["memory_enabled", "memory_disabled", "memory_cleared"] as const;

/** Delete everything memory holds for a repository; the switch stays as it is. */
export async function deleteMemory(db: MemoryDb, repositoryId: string, actorId: string | null = null): Promise<void> {
  const now = new Date();
  await db.batch([
    db.delete(mf).where(eq(mf.repositoryId, repositoryId)),
    // Versions and evidence go with their items (cascade).
    db.delete(schema.memoryItem).where(eq(schema.memoryItem.repositoryId, repositoryId)),
    db.delete(schema.memoryFeedback).where(eq(schema.memoryFeedback.repositoryId, repositoryId)),
    db.delete(schema.memoryExtraction).where(eq(schema.memoryExtraction.repositoryId, repositoryId)),
    db
      .delete(schema.memoryEvent)
      .where(and(eq(schema.memoryEvent.repositoryId, repositoryId), notInArray(schema.memoryEvent.type, [...KEPT_ON_DELETE]))),
    eventInsert(db, {
      repositoryId,
      type: "memory_cleared",
      sourceId: actorId,
      actorId,
      observedAt: now,
      idempotencyKey: `cleared:${crypto.randomUUID()}`,
    }),
  ]);
}
