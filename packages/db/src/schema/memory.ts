import {
  AGENT_PROVIDERS,
  AI_VERDICTS,
  FINDING_SOURCES,
  MEMORY_CONFIDENCE,
  MEMORY_EVENT_TYPES,
  MEMORY_EVIDENCE_KINDS,
  MEMORY_EVIDENCE_RELATIONS,
  MEMORY_EXTRACTION_STATUSES,
  MEMORY_FINDING_ACTIONS,
  MEMORY_FINDING_STATUSES,
  MEMORY_FINDING_VERDICTS,
  MEMORY_ITEM_ACTIONS,
  MEMORY_ITEM_STATUSES,
  MEMORY_ITEM_TYPES,
  MEMORY_PRODUCERS,
  MEMORY_RESOLUTIONS,
  SEVERITIES,
} from "@openvscan/core";
import { relations } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { repository } from "./github";
import { pullRequest } from "./review";

const createdAt = integer("created_at", { mode: "timestamp" })
  .$defaultFn(() => new Date())
  .notNull();
const updatedAt = integer("updated_at", { mode: "timestamp" })
  .$defaultFn(() => new Date())
  .$onUpdate(() => new Date())
  .notNull();

/**
 * Whether a repository keeps a memory. Off until a maintainer turns it on;
 * while off nothing is recorded or retrieved. Coverage is read from the
 * `memory_enabled` / `memory_disabled` events.
 */
export const memorySettings = sqliteTable("memory_settings", {
  repositoryId: text("repository_id")
    .primaryKey()
    .references(() => repository.id, { onDelete: "cascade" }),
  enabled: integer("enabled", { mode: "boolean" }).default(false).notNull(),
  /** Bumped on every change, for compare-and-set updates. */
  revision: integer("revision").default(0).notNull(),
  /** Ask the repository's agent to learn from every merged pull request (owner's credential). */
  autoLearn: integer("auto_learn", { mode: "boolean" }).default(false).notNull(),
  createdAt,
  updatedAt,
});

/**
 * Append-only journal of what memory was built from. One row per logical
 * event: a replayed webhook or a retried workflow step hits the unique
 * `idempotency_key` and is dropped.
 */
export const memoryEvent = sqliteTable(
  "memory_event",
  {
    id: text("id").primaryKey(),
    repositoryId: text("repository_id")
      .notNull()
      .references(() => repository.id, { onDelete: "cascade" }),
    type: text("type", { enum: MEMORY_EVENT_TYPES }).notNull(),
    /** The run, pull request or user the event is about. */
    sourceId: text("source_id"),
    prNumber: integer("pr_number"),
    commitSha: text("commit_sha"),
    /** The OpenVScan user behind a settings change. */
    actorId: text("actor_id"),
    /** Small, typed summary; never source code. */
    data: text("data", { mode: "json" }).$type<Record<string, unknown>>(),
    observedAt: integer("observed_at", { mode: "timestamp" }).notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    createdAt,
  },
  (t) => [
    uniqueIndex("memory_event_key_uq").on(t.repositoryId, t.idempotencyKey),
    index("memory_event_repo_idx").on(t.repositoryId, t.observedAt),
  ],
);

/**
 * One row per distinct finding (by fingerprint) a repository's reviews have
 * reported, however many runs repeated it. Metadata only: no code, no
 * scanner output beyond the title.
 */
export const memoryFinding = sqliteTable(
  "memory_finding",
  {
    id: text("id").primaryKey(),
    repositoryId: text("repository_id")
      .notNull()
      .references(() => repository.id, { onDelete: "cascade" }),
    fingerprint: text("fingerprint").notNull(),
    source: text("source", { enum: FINDING_SOURCES }).notNull(),
    ruleId: text("rule_id"),
    cwe: text("cwe"),
    title: text("title").notNull(),
    /** Latest severity reported. */
    severity: text("severity", { enum: SEVERITIES }).notNull(),
    filePath: text("file_path"),
    /** Latest AI verdict, if the AI triaged it. */
    aiVerdict: text("ai_verdict", { enum: AI_VERDICTS }),
    /** A pull request changed the lines it sits on, at least once. */
    seenInDiff: integer("seen_in_diff", { mode: "boolean" }).default(false).notNull(),
    /** The first pull request whose own changes it sat on: the one that introduced it. */
    introducedPrNumber: integer("introduced_pr_number"),
    status: text("status", { enum: MEMORY_FINDING_STATUSES }).default("open").notNull(),
    firstSeenAt: integer("first_seen_at", { mode: "timestamp" }).notNull(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp" }).notNull(),
    firstRunId: text("first_run_id").notNull(),
    lastRunId: text("last_run_id").notNull(),
    /** Distinct runs that reported it. */
    runCount: integer("run_count").default(1).notNull(),
    /** Pull requests whose reviews reported it (last MEMORY_PR_LIST_LIMIT). */
    prNumbers: text("pr_numbers", { mode: "json" }).$type<number[]>().default([]).notNull(),
    /** Times it came back after being resolved. */
    recurrences: integer("recurrences").default(0).notNull(),
    resolution: text("resolution", { enum: MEMORY_RESOLUTIONS }),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
    resolvedPrNumber: integer("resolved_pr_number"),
    resolvedCommitSha: text("resolved_commit_sha"),
    /** A maintainer's verdict: context for later triage, never a suppression. */
    humanVerdict: text("human_verdict", { enum: MEMORY_FINDING_VERDICTS }),
    humanVerdictBy: text("human_verdict_by"),
    humanVerdictAt: integer("human_verdict_at", { mode: "timestamp" }),
    createdAt,
    updatedAt,
  },
  (t) => [
    uniqueIndex("memory_finding_repo_fp_uq").on(t.repositoryId, t.fingerprint),
    index("memory_finding_repo_status_idx").on(t.repositoryId, t.status, t.lastSeenAt),
    index("memory_finding_repo_path_idx").on(t.repositoryId, t.filePath),
  ],
);

/**
 * An observation about a repository: a convention, an architecture note, a
 * verified fix or a recurring pattern. Its text lives in versions; only
 * `verified` items reach a reviewer. `dedupe_key` stops the engine creating
 * the same fact twice.
 */
export const memoryItem = sqliteTable(
  "memory_item",
  {
    id: text("id").primaryKey(),
    repositoryId: text("repository_id")
      .notNull()
      .references(() => repository.id, { onDelete: "cascade" }),
    type: text("type", { enum: MEMORY_ITEM_TYPES }).notNull(),
    status: text("status", { enum: MEMORY_ITEM_STATUSES }).notNull(),
    currentVersion: integer("current_version").default(1).notNull(),
    /** Files or globs it applies to; empty = the whole repository. */
    scopePaths: text("scope_paths", { mode: "json" }).$type<string[]>().default([]).notNull(),
    /** Rule ids and CWEs it concerns, for matching against a review's findings. */
    tags: text("tags", { mode: "json" }).$type<string[]>().default([]).notNull(),
    dedupeKey: text("dedupe_key"),
    firstSeenAt: integer("first_seen_at", { mode: "timestamp" }).notNull(),
    lastVerifiedAt: integer("last_verified_at", { mode: "timestamp" }),
    /** Candidates are deleted, and verified notes need re-confirming, after this. */
    expiresAt: integer("expires_at", { mode: "timestamp" }),
    createdAt,
    updatedAt,
  },
  (t) => [
    uniqueIndex("memory_item_dedupe_uq").on(t.repositoryId, t.dedupeKey),
    index("memory_item_repo_status_idx").on(t.repositoryId, t.status, t.type),
  ],
);

/** The text of an observation, one row per edit. Never rewritten. */
export const memoryVersion = sqliteTable(
  "memory_version",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => memoryItem.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    statement: text("statement").notNull(),
    rationale: text("rationale"),
    confidence: text("confidence", { enum: MEMORY_CONFIDENCE }).notNull(),
    producer: text("producer", { enum: MEMORY_PRODUCERS }).notNull(),
    /** The maintainer who wrote or edited it. */
    actorId: text("actor_id"),
    createdAt,
  },
  (t) => [primaryKey({ columns: [t.itemId, t.version] })],
);

/** What an observation rests on: pull requests, commits, findings, file ranges. */
export const memoryEvidence = sqliteTable(
  "memory_evidence",
  {
    id: text("id").primaryKey(),
    itemId: text("item_id")
      .notNull()
      .references(() => memoryItem.id, { onDelete: "cascade" }),
    /** The version it was added with. */
    version: integer("version").notNull(),
    kind: text("kind", { enum: MEMORY_EVIDENCE_KINDS }).notNull(),
    relation: text("relation", { enum: MEMORY_EVIDENCE_RELATIONS }).default("supports").notNull(),
    prNumber: integer("pr_number"),
    commitSha: text("commit_sha"),
    fingerprint: text("fingerprint"),
    path: text("path"),
    startLine: integer("start_line"),
    endLine: integer("end_line"),
    note: text("note"),
    createdAt,
  },
  (t) => [index("memory_evidence_item_idx").on(t.itemId), index("memory_evidence_path_idx").on(t.path)],
);

/**
 * Who did what to an observation or a finding, and why. Kept when the
 * observation is deleted (with the reason dropped), as an audit trail.
 */
export const memoryFeedback = sqliteTable(
  "memory_feedback",
  {
    id: text("id").primaryKey(),
    repositoryId: text("repository_id")
      .notNull()
      .references(() => repository.id, { onDelete: "cascade" }),
    targetType: text("target_type", { enum: ["item", "finding"] }).notNull(),
    targetId: text("target_id").notNull(),
    version: integer("version"),
    action: text("action", { enum: [...MEMORY_ITEM_ACTIONS, ...MEMORY_FINDING_ACTIONS] }).notNull(),
    actorId: text("actor_id").notNull(),
    reason: text("reason"),
    createdAt,
  },
  (t) => [index("memory_feedback_target_idx").on(t.targetType, t.targetId)],
);

/**
 * A maintainer asked the repository's agent to propose observations from a
 * merged pull request. One per pull request; a failed one can be retried.
 */
export const memoryExtraction = sqliteTable(
  "memory_extraction",
  {
    id: text("id").primaryKey(),
    repositoryId: text("repository_id")
      .notNull()
      .references(() => repository.id, { onDelete: "cascade" }),
    pullRequestId: text("pull_request_id")
      .notNull()
      .references(() => pullRequest.id, { onDelete: "cascade" }),
    prNumber: integer("pr_number").notNull(),
    /** The review whose diff the agent reads: the last one of the merged head. */
    runId: text("run_id").notNull(),
    agent: text("agent", { enum: AGENT_PROVIDERS }).notNull(),
    agentModel: text("agent_model"),
    status: text("status", { enum: MEMORY_EXTRACTION_STATUSES }).default("queued").notNull(),
    attempt: integer("attempt").default(1).notNull(),
    candidates: integer("candidates"),
    /** Proposals dropped by validation, with why (no text of theirs). */
    rejected: text("rejected", { mode: "json" }).$type<string[]>(),
    error: text("error"),
    requestedBy: text("requested_by").notNull(),
    startedAt: integer("started_at", { mode: "timestamp" }),
    completedAt: integer("completed_at", { mode: "timestamp" }),
    createdAt,
    updatedAt,
  },
  (t) => [uniqueIndex("memory_extraction_pr_uq").on(t.pullRequestId)],
);

export const memoryItemRelations = relations(memoryItem, ({ one, many }) => ({
  repository: one(repository, { fields: [memoryItem.repositoryId], references: [repository.id] }),
  versions: many(memoryVersion),
  evidence: many(memoryEvidence),
}));

export const memoryVersionRelations = relations(memoryVersion, ({ one }) => ({
  item: one(memoryItem, { fields: [memoryVersion.itemId], references: [memoryItem.id] }),
}));

export const memoryEvidenceRelations = relations(memoryEvidence, ({ one }) => ({
  item: one(memoryItem, { fields: [memoryEvidence.itemId], references: [memoryItem.id] }),
}));

export const memoryExtractionRelations = relations(memoryExtraction, ({ one }) => ({
  repository: one(repository, { fields: [memoryExtraction.repositoryId], references: [repository.id] }),
  pullRequest: one(pullRequest, { fields: [memoryExtraction.pullRequestId], references: [pullRequest.id] }),
}));

export const memorySettingsRelations = relations(memorySettings, ({ one }) => ({
  repository: one(repository, { fields: [memorySettings.repositoryId], references: [repository.id] }),
}));

export const memoryEventRelations = relations(memoryEvent, ({ one }) => ({
  repository: one(repository, { fields: [memoryEvent.repositoryId], references: [repository.id] }),
}));

export const memoryFindingRelations = relations(memoryFinding, ({ one }) => ({
  repository: one(repository, { fields: [memoryFinding.repositoryId], references: [repository.id] }),
}));
