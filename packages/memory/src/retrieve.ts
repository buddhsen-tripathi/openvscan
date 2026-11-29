import * as schema from "@openvscan/db";
import { chunk } from "@openvscan/db";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { MemoryDb } from "./db";
import { findingTags, type SelectedNote, selectNotes } from "./logic";
import { isMemoryEnabled } from "./record";

/**
 * What a review's AI agent learns from memory: verified observations
 * relevant to the change, and the history of the findings it triages.
 * Context only: nothing here changes a finding, its severity or the gate.
 */

/** Per scanner finding the agent triages: what memory knows of its fingerprint. */
export interface FindingHistory {
  /** A maintainer's verdict on it. */
  maintainerVerdict: "confirmed" | "false_positive" | null;
  /** It was fixed before (by `#resolvedPr`, if known) and is back. */
  fixedBefore: { prNumber: number | null } | null;
  /** Times it came back after a fix. */
  recurrences: number;
  /** Earlier reviews that reported it. */
  reviews: number;
}

export interface ReviewContext {
  notes: SelectedNote[];
  history: Map<string, FindingHistory>;
}

/** Most verified items considered before ranking, most recently confirmed first. */
const ITEM_SCAN_LIMIT = 5000;

export async function retrieveForReview(
  db: MemoryDb,
  input: {
    repositoryId: string;
    runId: string;
    changedPaths: readonly string[];
    findings: readonly { fingerprint: string; ruleId: string | null; cwe: string | null }[];
  },
): Promise<ReviewContext | null> {
  // Checked at the time of the review: turning memory off stops retrieval at once.
  if (!(await isMemoryEnabled(db, input.repositoryId))) return null;

  const mi = schema.memoryItem;
  const mv = schema.memoryVersion;
  const candidates = await db
    .select({
      id: mi.id,
      version: mi.currentVersion,
      type: mi.type,
      statement: mv.statement,
      scopePaths: mi.scopePaths,
      tags: mi.tags,
      lastVerifiedAt: mi.lastVerifiedAt,
    })
    .from(mi)
    .innerJoin(mv, and(eq(mv.itemId, mi.id), eq(mv.version, mi.currentVersion)))
    // Only verified observations ever reach a reviewer.
    .where(and(eq(mi.repositoryId, input.repositoryId), eq(mi.status, "verified")))
    .orderBy(desc(mi.lastVerifiedAt), desc(mi.updatedAt))
    .limit(ITEM_SCAN_LIMIT);
  const notes = selectNotes(candidates, { changedPaths: input.changedPaths, findingTags: findingTags(input.findings) });

  const history = new Map<string, FindingHistory>();
  const mf = schema.memoryFinding;
  for (const fps of chunk([...new Set(input.findings.map((f) => f.fingerprint))], 90)) {
    const rows = await db
      .select({
        fingerprint: mf.fingerprint,
        humanVerdict: mf.humanVerdict,
        status: mf.status,
        resolvedPrNumber: mf.resolvedPrNumber,
        recurrences: mf.recurrences,
        runCount: mf.runCount,
      })
      .from(mf)
      .where(and(eq(mf.repositoryId, input.repositoryId), inArray(mf.fingerprint, fps)));
    for (const r of rows) {
      // This review is recorded after it publishes, so `resolved` here means it came back.
      const fixedBefore = r.status === "resolved" ? { prNumber: r.resolvedPrNumber } : null;
      if (!r.humanVerdict && !fixedBefore && !r.recurrences) continue;
      history.set(r.fingerprint, {
        maintainerVerdict: r.humanVerdict,
        fixedBefore,
        recurrences: r.recurrences,
        reviews: r.runCount,
      });
    }
  }

  // Which versions this review saw (never their text), once per run.
  await db
    .insert(schema.memoryEvent)
    .values({
      id: crypto.randomUUID(),
      repositoryId: input.repositoryId,
      type: "review_context",
      sourceId: input.runId,
      data: {
        items: notes.map((n) => ({ id: n.id, version: n.version, reason: n.reason })),
        findingHistory: history.size,
      },
      observedAt: new Date(),
      idempotencyKey: `context:${input.runId}`,
    })
    .onConflictDoNothing();
  return { notes, history };
}
