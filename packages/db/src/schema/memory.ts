import {
  MEMORY_EVENT_TYPES,
  MEMORY_FINDING_STATUSES,
  MEMORY_RESOLUTIONS,
  FINDING_SOURCES,
  SEVERITIES,
  AI_VERDICTS,
} from "@openvscan/core";
import { relations } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { repository } from "./github";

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
    createdAt,
    updatedAt,
  },
  (t) => [
    uniqueIndex("memory_finding_repo_fp_uq").on(t.repositoryId, t.fingerprint),
    index("memory_finding_repo_status_idx").on(t.repositoryId, t.status, t.lastSeenAt),
    index("memory_finding_repo_path_idx").on(t.repositoryId, t.filePath),
  ],
);

export const memorySettingsRelations = relations(memorySettings, ({ one }) => ({
  repository: one(repository, { fields: [memorySettings.repositoryId], references: [repository.id] }),
}));

export const memoryEventRelations = relations(memoryEvent, ({ one }) => ({
  repository: one(repository, { fields: [memoryEvent.repositoryId], references: [repository.id] }),
}));

export const memoryFindingRelations = relations(memoryFinding, ({ one }) => ({
  repository: one(repository, { fields: [memoryFinding.repositoryId], references: [repository.id] }),
}));
