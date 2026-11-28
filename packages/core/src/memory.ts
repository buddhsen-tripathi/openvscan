/**
 * Repository memory: an opt-in, per-repository record of what reviews have
 * found and what was fixed. Memory is context for reviewers, never policy:
 * nothing here changes scanner settings, severities or the check conclusion.
 */

/** What the event journal records. `idempotency_key` makes each one land once. */
export const MEMORY_EVENT_TYPES = [
  "memory_enabled",
  "memory_disabled",
  "review_completed",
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
 */
export const MEMORY_RESOLUTIONS = ["fixed_in_pr"] as const;
export type MemoryResolution = (typeof MEMORY_RESOLUTIONS)[number];

/** Pull request numbers kept per finding, newest last. */
export const MEMORY_PR_LIST_LIMIT = 20;
