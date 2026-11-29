import { z } from "zod";

/**
 * Repository memory: an opt-in, per-repository record of what reviews have
 * found and what was fixed. Memory is context for reviewers, never policy:
 * nothing here changes scanner settings, severities or the check conclusion.
 */

/** What the event journal records. `idempotency_key` makes each one land once. */
export const MEMORY_EVENT_TYPES = [
  "memory_enabled",
  "memory_cleared",
  /** Past reviews replayed when memory was turned on. */
  "memory_imported",
  "memory_disabled",
  "review_completed",
  /** What memory gave a review's AI agent: item ids and versions, never text. */
  "review_context",
  "pr_merged",
  "pr_closed",
] as const;
export type MemoryEventType = (typeof MEMORY_EVENT_TYPES)[number];

/**
 * A finding's place in the repository's history, tracked by fingerprint:
 * - `open`: the latest review that could see it still reported it.
 * - `resolved`: established as fixed (see `MEMORY_RESOLUTIONS`).
 */
export const MEMORY_FINDING_STATUSES = ["open", "resolved"] as const;
export type MemoryFindingStatus = (typeof MEMORY_FINDING_STATUSES)[number];

/**
 * How a finding came to be resolved. `fixed_in_pr`: an earlier review of a
 * pull request reported it, the same scanner ran cleanly on the reviewed
 * head and no longer did, and that head is what merged. The engine
 * establishes this itself; a finding merely going missing doesn't count.
 * `maintainer_confirmed`: a maintainer marked the fix as accepted.
 */
export const MEMORY_RESOLUTIONS = ["fixed_in_pr", "maintainer_confirmed"] as const;
export type MemoryResolution = (typeof MEMORY_RESOLUTIONS)[number];

/** Pull request numbers kept per finding, newest last. */
export const MEMORY_PR_LIST_LIMIT = 20;

/* ------------------------------ Observations ----------------------------- */

/**
 * What an observation is about.
 * - `convention`: how this codebase does something (e.g. tenant scoping).
 * - `architecture`: how parts fit together (e.g. billing goes through X).
 * - `remediation`: a fix a merged pull request made, established by the engine.
 * - `recurring_pattern`: the same class of finding introduced by different
 *   pull requests in one area, established by the engine.
 */
export const MEMORY_ITEM_TYPES = ["convention", "architecture", "remediation", "recurring_pattern"] as const;
export type MemoryItemType = (typeof MEMORY_ITEM_TYPES)[number];

export const MEMORY_ITEM_TYPE_INFO: Record<MemoryItemType, { label: string; plural: string }> = {
  convention: { label: "Convention", plural: "Conventions" },
  architecture: { label: "Architecture", plural: "Architecture" },
  remediation: { label: "Fix", plural: "Fixes" },
  recurring_pattern: { label: "Recurring pattern", plural: "Recurring patterns" },
};

/**
 * Lifecycle. Only `verified` observations ever reach a reviewer.
 * candidate → verified | rejected; verified → stale | archived;
 * stale → verified (re-confirmed) | archived; archived → candidate.
 */
export const MEMORY_ITEM_STATUSES = ["candidate", "verified", "stale", "archived", "rejected"] as const;
export type MemoryItemStatus = (typeof MEMORY_ITEM_STATUSES)[number];

/** Who produced a version: the engine from its own records, a maintainer, or the extraction agent. */
export const MEMORY_PRODUCERS = ["engine", "maintainer", "agent"] as const;
export type MemoryProducer = (typeof MEMORY_PRODUCERS)[number];

/**
 * - `established`: the engine verified it, or a maintainer wrote or confirmed it.
 * - `likely`: an agent proposed it from one merged pull request.
 */
export const MEMORY_CONFIDENCE = ["established", "likely"] as const;
export type MemoryConfidence = (typeof MEMORY_CONFIDENCE)[number];

export const MEMORY_EVIDENCE_KINDS = ["pull_request", "commit", "finding", "file"] as const;
export type MemoryEvidenceKind = (typeof MEMORY_EVIDENCE_KINDS)[number];

export const MEMORY_EVIDENCE_RELATIONS = ["supports", "contradicts"] as const;
export type MemoryEvidenceRelation = (typeof MEMORY_EVIDENCE_RELATIONS)[number];

/** Maintainer actions on an observation; each is journaled in `memory_feedback`. */
export const MEMORY_ITEM_ACTIONS = ["confirm", "reject", "correct", "archive", "restore", "revalidate", "delete"] as const;
export type MemoryItemAction = (typeof MEMORY_ITEM_ACTIONS)[number];

/** A maintainer's verdict on a finding in the history: triage context, never a suppression. */
export const MEMORY_FINDING_VERDICTS = ["confirmed", "false_positive"] as const;
export type MemoryFindingVerdict = (typeof MEMORY_FINDING_VERDICTS)[number];

/** Maintainer actions on a finding in the history. */
export const MEMORY_FINDING_ACTIONS = ["confirm", "false_positive", "accept_fix", "clear"] as const;
export type MemoryFindingAction = (typeof MEMORY_FINDING_ACTIONS)[number];

export const MEMORY_EXTRACTION_STATUSES = ["queued", "running", "completed", "failed"] as const;
export type MemoryExtractionStatus = (typeof MEMORY_EXTRACTION_STATUSES)[number];

export const MEMORY_LIMITS = {
  statement: 400,
  rationale: 800,
  /** Paths or globs an observation applies to. */
  scopePaths: 8,
  evidence: 8,
  candidatesPerExtraction: 10,
  /** Unreviewed candidates are deleted after this many days. */
  candidateTtlDays: 180,
  /** Conventions and architecture notes need re-confirming after this many days. */
  verifiedTtlDays: 365,
  /** Fixes recorded as observations per merged pull request (most severe first). */
  remediationsPerMerge: 25,
  /** Verified observations one review's agent gets, and their total text (~10,000 tokens). */
  reviewNotes: 100,
  reviewChars: 40000,
  /** Turning memory on replays this many days of stored reviews, up to `importReviews`. */
  importDays: 365,
  importReviews: 5000,
  /** Merged pull requests "Learn from the last N" queues at once. */
  learnBatch: 50,
  /** Tries to read one pull request before it's given up on. */
  extractionAttempts: 3,
  /** Longest period one rewind covers. */
  rewindDays: 366,
  /** Observations a snapshot lists per kind, newest first; the rest are counted. */
  snapshotNotes: 200,
  snapshotFixes: 50,
} as const;

/* ------------------------------ Extraction ------------------------------- */

/**
 * What the extraction agent may write: conventions and architecture notes it
 * read in one merged pull request's diff, each resting on lines of that diff.
 * Untrusted until the engine has validated it (`validateProposals`), and
 * even then only a candidate until a maintainer confirms it.
 */
export const MemoryProposalSchema = z.object({
  observations: z
    .array(
      z.object({
        type: z.enum(["convention", "architecture"]),
        statement: z.string().trim().min(1).max(MEMORY_LIMITS.statement),
        rationale: z.string().trim().max(MEMORY_LIMITS.rationale).optional(),
        /** Files or globs it applies to, relative to the repository root. */
        paths: z.array(z.string().trim().min(1).max(300)).max(MEMORY_LIMITS.scopePaths).default([]),
        evidence: z
          .array(
            z.object({
              path: z.string().trim().min(1).max(500),
              line: z.number().int().positive().optional(),
              endLine: z.number().int().positive().optional(),
            }),
          )
          .min(1)
          .max(MEMORY_LIMITS.evidence),
      }),
    )
    // More than are kept, so one extra proposal doesn't fail the whole file.
    .max(30),
  /** Handles (`n3`) of existing notes the current code contradicts. */
  outdated: z.array(z.string().trim().max(20)).max(200).default([]),
});
export type MemoryProposal = z.infer<typeof MemoryProposalSchema>;
export type MemoryProposalObservation = MemoryProposal["observations"][number];

export const MEMORY_PROPOSAL_FORMAT = `{
  "observations": [
    {
      "type": "convention" | "architecture",
      "statement": "One sentence, at most ${MEMORY_LIMITS.statement} characters: how this codebase does something.",
      "rationale": "Optional: why, from the diff.",
      "paths": ["src/api/**"],
      "evidence": [{ "path": "src/api/orders.ts", "line": 42, "endLine": 48 }]
    }
  ],
  "outdated": ["n3"]
}`;
