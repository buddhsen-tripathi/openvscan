import { MEMORY_LIMITS } from "@openvscan/core";
import * as schema from "@openvscan/db";
import { and, desc, eq, gte, inArray, or } from "drizzle-orm";
import type { MemoryDb } from "./db";
import { recordPatterns } from "./items";
import type { ChangedFile } from "./logic";
import { type ImportSummary, isMemoryEnabled, recordPullRequestClosed, recordReview } from "./record";

/**
 * Turning memory on replays the repository's stored reviews (and the merges
 * between them) from the last `importDays`, in time order, through the same
 * rules as live recording: so a finding fixed by a merge and reported again
 * later counts as having come back. Deterministic and AI-free; it reads only
 * what OpenVScan already stored. Every step is idempotent (journal keys), so
 * re-running it, or overlapping with live recording, changes nothing twice.
 */

const DAY_MS = 86_400_000;

export type ImportStep =
  | { kind: "review"; runId: string; at: number }
  | {
      kind: "close";
      pullRequestId: string;
      merged: boolean;
      headSha: string;
      mergeCommitSha: string | null;
      at: number;
    };

/** What an import will replay, oldest first. Small enough for a workflow step's output. */
export async function importPlan(
  db: MemoryDb,
  repositoryId: string,
  now = new Date(),
): Promise<{ from: string; to: string; steps: ImportStep[]; truncated: boolean }> {
  const from = new Date(now.getTime() - MEMORY_LIMITS.importDays * DAY_MS);
  const runs = await db
    .select({ id: schema.run.id, completedAt: schema.run.completedAt, createdAt: schema.run.createdAt })
    .from(schema.run)
    .where(
      and(
        eq(schema.run.repositoryId, repositoryId),
        eq(schema.run.status, "completed"),
        gte(schema.run.createdAt, from),
      ),
    )
    // The newest reviews matter most when there are more than one import takes.
    .orderBy(desc(schema.run.createdAt))
    .limit(MEMORY_LIMITS.importReviews + 1);
  const truncated = runs.length > MEMORY_LIMITS.importReviews;
  const kept = runs.slice(0, MEMORY_LIMITS.importReviews);
  const oldest = kept.length ? Math.min(...kept.map((r) => r.createdAt.getTime())) : from.getTime();

  const prs = await db
    .select({
      id: schema.pullRequest.id,
      state: schema.pullRequest.state,
      headSha: schema.pullRequest.headSha,
      mergeCommitSha: schema.pullRequest.mergeCommitSha,
      closedAt: schema.pullRequest.closedAt,
      updatedAt: schema.pullRequest.updatedAt,
    })
    .from(schema.pullRequest)
    .where(
      and(
        eq(schema.pullRequest.repositoryId, repositoryId),
        inArray(schema.pullRequest.state, ["merged", "closed"]),
        // Pull requests closed before `closed_at` was stored: the last update is the close.
        or(gte(schema.pullRequest.closedAt, new Date(oldest)), gte(schema.pullRequest.updatedAt, new Date(oldest))),
      ),
    );

  const steps: ImportStep[] = [
    ...kept.map((r): ImportStep => ({ kind: "review", runId: r.id, at: (r.completedAt ?? r.createdAt).getTime() })),
    ...prs.map(
      (p): ImportStep => ({
        kind: "close",
        pullRequestId: p.id,
        merged: p.state === "merged",
        headSha: p.headSha,
        mergeCommitSha: p.mergeCommitSha,
        at: (p.closedAt ?? p.updatedAt).getTime(),
      }),
    ),
  ].filter((s) => s.at <= now.getTime());
  // A close and a review at the same second: the review came first.
  steps.sort((a, b) => a.at - b.at || (a.kind === b.kind ? 0 : a.kind === "review" ? -1 : 1));
  return { from: from.toISOString(), to: now.toISOString(), steps, truncated };
}

/**
 * Replay some steps. Stops (returning false) when memory was turned off
 * meanwhile. Recurring patterns are derived once, in `finishImport`.
 */
export async function importSteps(
  db: MemoryDb,
  repositoryId: string,
  steps: readonly ImportStep[],
  loadChangedFiles?: (runId: string) => Promise<readonly ChangedFile[] | null>,
): Promise<{ reviews: number; merges: number; stopped: boolean }> {
  let reviews = 0;
  let merges = 0;
  for (const s of steps) {
    if (s.kind === "review") {
      const r = await recordReview(db, s.runId, { patterns: false });
      if (!r.recorded && r.reason === "memory is off") return { reviews, merges, stopped: true };
      if (r.recorded) reviews++;
    } else {
      const r = await recordPullRequestClosed(db, {
        pullRequestId: s.pullRequestId,
        merged: s.merged,
        headSha: s.headSha,
        mergeCommitSha: s.mergeCommitSha,
        closedAt: new Date(s.at),
        loadChangedFiles,
      });
      if (!r.recorded && r.reason === "memory is off") return { reviews, merges, stopped: true };
      if (r.recorded && s.merged) merges++;
    }
  }
  return { reviews, merges, stopped: false };
}

/** Derive patterns from the imported history, and journal the import. */
export async function finishImport(
  db: MemoryDb,
  repositoryId: string,
  summary: ImportSummary,
  key: string,
): Promise<void> {
  if (!(await isMemoryEnabled(db, repositoryId))) return;
  await recordPatterns(db, repositoryId);
  await db
    .insert(schema.memoryEvent)
    .values({
      id: crypto.randomUUID(),
      repositoryId,
      type: "memory_imported",
      data: { ...summary },
      observedAt: new Date(),
      idempotencyKey: `imported:${key}`,
    })
    .onConflictDoNothing();
}
