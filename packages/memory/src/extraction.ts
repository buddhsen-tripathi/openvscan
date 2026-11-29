import { type AgentProvider, MEMORY_LIMITS } from "@openvscan/core";
import * as schema from "@openvscan/db";
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { type MemoryDb, runBatch, type Statement } from "./db";
import { evidenceStatements, itemStatements } from "./items";
import { statementKey, type ValidCandidate } from "./logic";
import { isMemoryEnabled } from "./record";

/**
 * Extraction: on a maintainer's request, the repository's agent reads one
 * merged pull request's diff and proposes conventions and architecture
 * notes. Proposals are validated (`validateProposals`) and stored as
 * candidates, which reach no reviewer until a maintainer confirms them.
 */

const mx = schema.memoryExtraction;

export class MemoryExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryExtractionError";
  }
}

/** The completed review of exactly the commit that merged: its diff is what the agent reads. */
async function finalReview(db: MemoryDb, pr: { id: string; headSha: string }) {
  return db.query.run.findFirst({
    where: and(eq(schema.run.pullRequestId, pr.id), eq(schema.run.status, "completed"), eq(schema.run.headSha, pr.headSha)),
    columns: { id: true },
    orderBy: desc(schema.run.createdAt),
  });
}

/** Merged pull requests a maintainer can extract from, newest first, with any extraction so far. */
export async function extractablePullRequests(db: MemoryDb, repositoryId: string, limit = 50) {
  const prs = await db.query.pullRequest.findMany({
    where: and(eq(schema.pullRequest.repositoryId, repositoryId), eq(schema.pullRequest.state, "merged")),
    columns: { id: true, number: true, title: true, author: true, headSha: true, updatedAt: true },
    orderBy: desc(schema.pullRequest.updatedAt),
    limit,
  });
  if (!prs.length) return [];
  const ids = prs.map((p) => p.id);
  const [extractions, runs] = await Promise.all([
    db
      .select({
        pullRequestId: mx.pullRequestId,
        id: mx.id,
        status: mx.status,
        attempt: mx.attempt,
        candidates: mx.candidates,
        error: mx.error,
        rejected: mx.rejected,
        completedAt: mx.completedAt,
      })
      .from(mx)
      .where(inArray(mx.pullRequestId, ids)),
    db
      .select({ pullRequestId: schema.run.pullRequestId, headSha: schema.run.headSha })
      .from(schema.run)
      .where(and(inArray(schema.run.pullRequestId, ids), eq(schema.run.status, "completed"))),
  ]);
  const byPr = new Map(extractions.map((e) => [e.pullRequestId, e]));
  return prs.map((p) => ({
    ...p,
    reviewed: runs.some((r) => r.pullRequestId === p.id && r.headSha === p.headSha),
    extraction: byPr.get(p.id) ?? null,
  }));
}

/**
 * Queue an extraction. One per pull request: a failed one is retried in
 * place (its attempt number goes up), a finished one stays finished.
 */
export async function requestExtraction(
  db: MemoryDb,
  input: { repositoryId: string; pullRequestId: string; actorId: string; agent: AgentProvider; agentModel: string | null },
): Promise<{ id: string; attempt: number }> {
  if (!(await isMemoryEnabled(db, input.repositoryId))) throw new MemoryExtractionError("Turn repository memory on first.");
  const pr = await db.query.pullRequest.findFirst({
    where: and(eq(schema.pullRequest.id, input.pullRequestId), eq(schema.pullRequest.repositoryId, input.repositoryId)),
    columns: { id: true, number: true, state: true, headSha: true },
  });
  if (!pr) throw new MemoryExtractionError("That pull request isn't in this repository.");
  if (pr.state !== "merged") throw new MemoryExtractionError("Only merged pull requests can be learned from.");
  const run = await finalReview(db, pr);
  if (!run) {
    throw new MemoryExtractionError(`#${pr.number} has no completed review of the commit that merged, so there's no diff to read.`);
  }
  const existing = await db.query.memoryExtraction.findFirst({ where: eq(mx.pullRequestId, pr.id) });
  if (existing) {
    if (existing.status === "completed") throw new MemoryExtractionError(`#${pr.number} was already learned from.`);
    if (existing.status !== "failed") throw new MemoryExtractionError(`#${pr.number} is already being read.`);
    if (existing.attempt >= MEMORY_LIMITS.extractionAttempts) {
      throw new MemoryExtractionError(`#${pr.number} couldn't be read after ${MEMORY_LIMITS.extractionAttempts} tries.`);
    }
    const attempt = existing.attempt + 1;
    const updated = await db
      .update(mx)
      .set({
        status: "queued",
        attempt,
        runId: run.id,
        agent: input.agent,
        agentModel: input.agentModel,
        error: null,
        rejected: null,
        candidates: null,
        requestedBy: input.actorId,
        startedAt: null,
        completedAt: null,
      })
      .where(and(eq(mx.id, existing.id), eq(mx.status, "failed"), eq(mx.attempt, existing.attempt)))
      .returning({ id: mx.id });
    if (!updated.length) throw new MemoryExtractionError(`#${pr.number} is already being read.`);
    return { id: existing.id, attempt };
  }
  const id = crypto.randomUUID();
  const inserted = await db
    .insert(mx)
    .values({
      id,
      repositoryId: input.repositoryId,
      pullRequestId: pr.id,
      prNumber: pr.number,
      runId: run.id,
      agent: input.agent,
      agentModel: input.agentModel,
      requestedBy: input.actorId,
    })
    .onConflictDoNothing()
    .returning({ id: mx.id });
  if (!inserted.length) throw new MemoryExtractionError(`#${pr.number} is already being read.`);
  return { id, attempt: 1 };
}

/** Everything the extraction workflow needs, or null when it was deleted meanwhile. */
export async function extractionContext(db: MemoryDb, id: string) {
  const x = await db.query.memoryExtraction.findFirst({
    where: eq(mx.id, id),
    with: {
      pullRequest: { columns: { number: true, title: true, headSha: true } },
      repository: {
        columns: { userId: true, fullName: true, owner: true, name: true, defaultBranch: true },
        with: { installation: { columns: { installationId: true } } },
      },
    },
  });
  if (!x) return null;
  return {
    id: x.id,
    attempt: x.attempt,
    status: x.status,
    repositoryId: x.repositoryId,
    userId: x.repository.userId,
    fullName: x.repository.fullName,
    owner: x.repository.owner,
    repo: x.repository.name,
    defaultBranch: x.repository.defaultBranch,
    installationId: x.repository.installation.installationId,
    prNumber: x.prNumber,
    prTitle: x.pullRequest.title,
    headSha: x.pullRequest.headSha,
    runId: x.runId,
    agent: x.agent,
    agentModel: x.agentModel,
  };
}

/** Statement keys of the observations already in memory, so the same one isn't proposed twice. */
export async function knownStatementKeys(db: MemoryDb, repositoryId: string): Promise<string[]> {
  const rows = await db
    .select({ statement: schema.memoryVersion.statement })
    .from(schema.memoryItem)
    .innerJoin(
      schema.memoryVersion,
      and(eq(schema.memoryVersion.itemId, schema.memoryItem.id), eq(schema.memoryVersion.version, schema.memoryItem.currentVersion)),
    )
    .where(and(eq(schema.memoryItem.repositoryId, repositoryId), inArray(schema.memoryItem.type, ["convention", "architecture"])));
  return [...new Set(rows.map((r) => statementKey(r.statement)))];
}

/** An observation already in memory, as the extraction agent sees it. */
export interface ExistingNote {
  /** Short handle for the prompt (`n1`, `n2`, …); mapped back to `itemId`. */
  ref: string;
  itemId: string;
  type: "convention" | "architecture";
  status: "candidate" | "verified" | "stale";
  statement: string;
}

/** Most notes the extraction agent is shown, newest first. */
export const EXISTING_NOTES_LIMIT = 200;

/**
 * The conventions and architecture notes a new extraction must not repeat,
 * and may find out of date: unreviewed, verified and stale ones.
 */
export async function existingNotes(db: MemoryDb, repositoryId: string): Promise<ExistingNote[]> {
  const rows = await db
    .select({
      itemId: schema.memoryItem.id,
      type: schema.memoryItem.type,
      status: schema.memoryItem.status,
      statement: schema.memoryVersion.statement,
    })
    .from(schema.memoryItem)
    .innerJoin(
      schema.memoryVersion,
      and(eq(schema.memoryVersion.itemId, schema.memoryItem.id), eq(schema.memoryVersion.version, schema.memoryItem.currentVersion)),
    )
    .where(
      and(
        eq(schema.memoryItem.repositoryId, repositoryId),
        inArray(schema.memoryItem.type, ["convention", "architecture"]),
        inArray(schema.memoryItem.status, ["candidate", "verified", "stale"]),
      ),
    )
    .orderBy(desc(schema.memoryItem.firstSeenAt), schema.memoryItem.id)
    .limit(EXISTING_NOTES_LIMIT);
  return rows.map((r, i) => ({
    ref: `n${i + 1}`,
    itemId: r.itemId,
    type: r.type as ExistingNote["type"],
    status: r.status as ExistingNote["status"],
    statement: r.statement,
  }));
}

/** Most notes one extraction may mark out of date. */
export const OUTDATED_PER_EXTRACTION = 20;

/**
 * The current version of the given notes, if they are still in a state an
 * extraction may mark out of date. Anything rejected, archived or deleted
 * since the agent started is left alone.
 */
export async function outdatedTargets(
  db: MemoryDb,
  repositoryId: string,
  itemIds: readonly string[],
): Promise<{ itemId: string; version: number }[]> {
  const ids = [...new Set(itemIds)].slice(0, OUTDATED_PER_EXTRACTION);
  if (!ids.length) return [];
  const rows = await db
    .select({ itemId: schema.memoryItem.id, version: schema.memoryItem.currentVersion })
    .from(schema.memoryItem)
    .where(
      and(
        eq(schema.memoryItem.repositoryId, repositoryId),
        inArray(schema.memoryItem.id, ids),
        inArray(schema.memoryItem.status, ["candidate", "verified", "stale"]),
      ),
    );
  return rows;
}

export async function markExtraction(
  db: MemoryDb,
  id: string,
  patch: Partial<Pick<typeof mx.$inferInsert, "status" | "error" | "startedAt" | "completedAt">>,
): Promise<void> {
  await db.update(mx).set(patch).where(eq(mx.id, id));
}

/** Store the validated proposals as candidates and finish the extraction, in one transaction. */
export async function saveExtraction(
  db: MemoryDb,
  input: {
    id: string;
    repositoryId: string;
    prNumber: number;
    headSha: string;
    accepted: readonly ValidCandidate[];
    rejected: readonly string[];
    /** Notes the agent found the current code contradicts. */
    outdated?: readonly { itemId: string; version: number }[];
    actorId?: string | null;
  },
): Promise<void> {
  const at = new Date();
  const statements: Statement[] = [];
  // Out of date: a verified note turns stale, and every one records the
  // contradiction, so a maintainer sees why before confirming or re-checking.
  // An agent's word never confirms, rejects or deletes anything.
  for (const o of input.outdated ?? []) {
    statements.push(
      db
        .update(schema.memoryItem)
        .set({ status: "stale", updatedAt: at })
        .where(and(eq(schema.memoryItem.id, o.itemId), eq(schema.memoryItem.status, "verified"))),
      ...(await evidenceStatements(db, o.itemId, o.version, [
        {
          kind: "pull_request",
          relation: "contradicts",
          prNumber: input.prNumber,
          commitSha: input.headSha,
          note: `Out of date with the current code (noticed while learning from #${input.prNumber})`,
        },
      ])),
    );
  }
  for (const c of input.accepted) {
    statements.push(
      ...(await itemStatements(db, input.repositoryId, {
        type: c.type,
        status: "candidate",
        statement: c.statement,
        rationale: c.rationale,
        confidence: "likely",
        producer: "agent",
        scopePaths: c.scopePaths,
        tags: [],
        dedupeKey: c.dedupeKey,
        evidence: [
          { kind: "pull_request", prNumber: input.prNumber, commitSha: input.headSha },
          ...c.evidence.map((e) => ({ kind: "file" as const, path: e.path, startLine: e.startLine, endLine: e.endLine })),
        ],
        at,
      })),
    );
  }
  statements.push(
    db
      .update(mx)
      .set({
        status: "completed",
        candidates: input.accepted.length,
        rejected: input.rejected.slice(0, 20),
        error: null,
        completedAt: at,
      })
      .where(eq(mx.id, input.id)),
  );
  await runBatch(db, statements);
}

/* --------------------------------- Queue --------------------------------- */

/** A running extraction older than this died without saying so: count it failed. */
const STUCK_AFTER_MS = 30 * 60 * 1000;

/**
 * Start the next queued extraction of a repository, if none is running:
 * one agent sandbox per repository at a time. Claimed in one statement, so
 * two callers can't both start one. Returns what to run, or null.
 */
export async function claimNextExtraction(
  db: MemoryDb,
  repositoryId: string,
  now = new Date(),
): Promise<{ id: string; attempt: number } | null> {
  await db
    .update(mx)
    .set({ status: "failed", error: "The agent stopped without reporting back. Try again.", completedAt: now })
    .where(
      and(eq(mx.repositoryId, repositoryId), eq(mx.status, "running"), lt(mx.startedAt, new Date(now.getTime() - STUCK_AFTER_MS))),
    );
  const claimed = await db
    .update(mx)
    .set({ status: "running", startedAt: now })
    .where(
      and(
        eq(
          mx.id,
          sql`(SELECT id FROM memory_extraction WHERE repository_id = ${repositoryId} AND status = 'queued' ORDER BY created_at, id LIMIT 1)`,
        ),
        sql`NOT EXISTS (SELECT 1 FROM memory_extraction WHERE repository_id = ${repositoryId} AND status = 'running')`,
      ),
    )
    .returning({ id: mx.id, attempt: mx.attempt });
  return claimed[0] ?? null;
}

/**
 * Queue extractions for the most recent merged pull requests not learned
 * from yet (and failed ones again), up to `limit`. Only pull requests whose
 * merged commit was reviewed qualify.
 */
export async function queueLearnBacklog(
  db: MemoryDb,
  input: { repositoryId: string; actorId: string; agent: AgentProvider; agentModel: string | null; limit: number },
): Promise<number> {
  const list = await extractablePullRequests(db, input.repositoryId, MEMORY_LIMITS.learnBatch * 2);
  let queued = 0;
  for (const pr of list) {
    if (queued >= input.limit) break;
    if (!pr.reviewed) continue;
    if (pr.extraction && pr.extraction.status !== "failed") continue;
    if (pr.extraction && pr.extraction.attempt >= MEMORY_LIMITS.extractionAttempts) continue;
    try {
      await requestExtraction(db, { ...input, pullRequestId: pr.id });
      queued++;
    } catch (err) {
      if (!(err instanceof MemoryExtractionError)) throw err;
    }
  }
  return queued;
}

/**
 * A merged pull request, with automatic learning on: queue it when the
 * repository's agent can run. Quietly does nothing otherwise.
 */
export async function queueOnMerge(db: MemoryDb, pullRequestId: string): Promise<{ repositoryId: string } | null> {
  const pr = await db.query.pullRequest.findFirst({
    where: eq(schema.pullRequest.id, pullRequestId),
    columns: { repositoryId: true },
    with: { repository: { columns: { userId: true, agent: true, agentModel: true } } },
  });
  if (!pr?.repository.agent) return null;
  const settings = await db.query.memorySettings.findFirst({
    where: eq(schema.memorySettings.repositoryId, pr.repositoryId),
  });
  if (!settings?.enabled || !settings.autoLearn) return null;
  const cred = await db.query.agentCredential.findFirst({
    where: and(eq(schema.agentCredential.userId, pr.repository.userId), eq(schema.agentCredential.provider, pr.repository.agent)),
    columns: { id: true },
  });
  if (!cred) return null;
  try {
    await requestExtraction(db, {
      repositoryId: pr.repositoryId,
      pullRequestId,
      actorId: pr.repository.userId,
      agent: pr.repository.agent,
      agentModel: pr.repository.agentModel,
    });
  } catch (err) {
    if (err instanceof MemoryExtractionError) return null;
    throw err;
  }
  return { repositoryId: pr.repositoryId };
}
