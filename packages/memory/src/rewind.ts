import { FINDING_SOURCES, type FindingSource, MEMORY_ITEM_TYPE_INFO, MEMORY_LIMITS, type MemoryItemType, SEVERITIES, type Severity } from "@openvscan/core";
import * as schema from "@openvscan/db";
import { and, count, desc, eq, gt, gte, inArray, isNull, lte } from "drizzle-orm";
import type { MemoryDb } from "./db";
import { componentOf, coveragePeriods, findingTags } from "./logic";
import { isoDay, mdText } from "./snapshot";

/**
 * A rewind: what a repository's reviews saw over a period. Every number is
 * counted from memory's own records, with no model involved, and says what
 * it counts: pull requests versus runs, findings by fingerprint, fixes the
 * engine verified versus ones a maintainer marked, the AI's dismissals versus
 * a maintainer's verdicts. Nothing is broken down by person.
 */

const ev = schema.memoryEvent;
const mf = schema.memoryFinding;
const mi = schema.memoryItem;
const mv = schema.memoryVersion;

export class MemoryRangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryRangeError";
  }
}

export interface RewindArea {
  component: string;
  findings: number;
  highest: Severity;
}

export interface MemoryRewind {
  repository: string;
  from: string;
  to: string;
  generatedAt: string;
  coverage: {
    /** When memory holds data for, within the period. */
    periods: { from: string; to: string }[];
    coveredDays: number;
    periodDays: number;
    complete: boolean;
  };
  reviews: {
    /** Completed review runs. */
    runs: number;
    /** Distinct pull requests with at least one completed review. */
    pullRequests: number;
    /** Runs on a branch, not a pull request. */
    branchRuns: number;
    conclusions: { pass: number; fail: number; neutral: number };
    ai: { ok: number; failed: number; off: number };
    /** Runs with more distinct findings than memory keeps per review. */
    truncated: number;
    /** More completed runs than one rewind reads. */
    capped: boolean;
  };
  merges: {
    merged: number;
    closedUnmerged: number;
    /** Merges whose fixes couldn't be checked: no review, or the merged commit wasn't the reviewed one. */
    unverifiable: number;
  };
  findings: {
    /** Distinct findings (by fingerprint) first reported in the period. */
    new: number;
    bySeverity: Record<Severity, number>;
    bySource: Partial<Record<FindingSource, number>>;
    /** Of the new ones, those sitting on lines a pull request changed. */
    introducedByPr: number;
    /** Of the new ones, those still open today. */
    stillOpen: number;
    areas: RewindArea[];
  };
  fixes: {
    /** Findings a merge in the period fixed, as the engine verified. */
    verified: number;
    /** Findings a maintainer marked fixed in the period. */
    byMaintainer: number;
  };
  /** Findings that had come back after a fix and were reported in the period. */
  recurring: number;
  verdicts: {
    /** A maintainer marked these false positives in the period. */
    maintainerFalsePositive: number;
    /** A maintainer confirmed these as real in the period. */
    maintainerConfirmed: number;
    /** The AI called these false positives and no maintainer has ruled on them. */
    aiDismissedOnly: number;
  };
  observations: {
    /** Recorded in the period, by kind, whatever their status now. */
    added: Record<MemoryItemType, number>;
    /** Maintainer actions on observations in the period. */
    confirmed: number;
    corrected: number;
    rejected: number;
    archived: number;
  };
  /** Verified recurring patterns that new findings in the period match: where prevention would pay off. */
  patterns: { id: string; statement: string; scopePaths: string[] }[];
  /** What to keep in mind reading the numbers. */
  caveats: string[];
}

/** Most completed reviews one rewind reads. */
const REVIEW_SCAN_LIMIT = 10000;
const FINDING_SCAN_LIMIT = 10000;
const AREAS = 8;
const PATTERNS = 10;
const DAY = 86_400_000;

type Period = { from: Date; to: Date };

function intersect(periods: Period[], window: Period): Period[] {
  const clipped = periods
    .map((p) => ({ from: p.from > window.from ? p.from : window.from, to: p.to < window.to ? p.to : window.to }))
    .filter((p) => p.from < p.to)
    .sort((a, b) => a.from.getTime() - b.from.getTime());
  const out: Period[] = [];
  for (const p of clipped) {
    const last = out.at(-1);
    if (last && p.from <= last.to) {
      if (p.to > last.to) last.to = p.to;
    } else out.push({ ...p });
  }
  return out;
}

const spanDays = (ps: Period[]) => ps.reduce((a, p) => a + (p.to.getTime() - p.from.getTime()), 0) / DAY;

/** Check and clamp a requested period: `to` no later than now, at most `MEMORY_LIMITS.rewindDays` long. */
export function rewindPeriod(from: Date, to: Date, now = new Date()): Period {
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new MemoryRangeError("Pick a valid date range.");
  const end = to > now ? now : to;
  if (from >= end) throw new MemoryRangeError("The start of the range must be before its end.");
  if (end.getTime() - from.getTime() > MEMORY_LIMITS.rewindDays * DAY) {
    throw new MemoryRangeError(`A rewind covers at most ${MEMORY_LIMITS.rewindDays} days.`);
  }
  return { from, to: end };
}

export async function buildRewind(
  db: MemoryDb,
  repositoryId: string,
  range: { from: Date; to: Date },
  now = new Date(),
): Promise<MemoryRewind> {
  const window = rewindPeriod(range.from, range.to, now);
  const { from, to } = window;
  const repo = await db.query.repository.findFirst({
    where: eq(schema.repository.id, repositoryId),
    columns: { fullName: true },
  });
  if (!repo) throw new Error("Repository not found");

  const inWindow = (col: typeof ev.observedAt | typeof mf.firstSeenAt) => and(gte(col, from), lte(col, to));
  const [toggles, imports, cleared, reviews, closes] = await Promise.all([
    db
      .select({ type: ev.type, observedAt: ev.observedAt })
      .from(ev)
      .where(and(eq(ev.repositoryId, repositoryId), inArray(ev.type, ["memory_enabled", "memory_disabled"]))),
    db
      .select({ data: ev.data })
      .from(ev)
      .where(and(eq(ev.repositoryId, repositoryId), eq(ev.type, "memory_imported"))),
    db
      .select({ observedAt: ev.observedAt })
      .from(ev)
      .where(and(eq(ev.repositoryId, repositoryId), eq(ev.type, "memory_cleared")))
      .orderBy(desc(ev.observedAt))
      .limit(1),
    db
      .select({ prNumber: ev.prNumber, data: ev.data })
      .from(ev)
      .where(and(eq(ev.repositoryId, repositoryId), eq(ev.type, "review_completed"), inWindow(ev.observedAt)))
      .limit(REVIEW_SCAN_LIMIT + 1),
    db
      .select({ type: ev.type, data: ev.data })
      .from(ev)
      .where(and(eq(ev.repositoryId, repositoryId), inArray(ev.type, ["pr_merged", "pr_closed"]), inWindow(ev.observedAt))),
  ]);

  /* Coverage: when memory was on, plus the window an import replayed, since the last wipe. */
  const recorded: Period[] = coveragePeriods(toggles as { type: "memory_enabled" | "memory_disabled"; observedAt: Date }[]).map((p) => ({
    from: p.from,
    to: p.to ?? now,
  }));
  for (const i of imports) {
    const d = i.data as { from?: string; to?: string } | null;
    if (d?.from && d.to) recorded.push({ from: new Date(d.from), to: new Date(d.to) });
  }
  const wipedAt = cleared[0]?.observedAt;
  const covered = intersect(recorded, wipedAt && wipedAt > from ? { from: wipedAt, to } : window);
  const coveredDays = spanDays(covered);
  const periodDays = (to.getTime() - from.getTime()) / DAY;

  /* Reviews */
  const capped = reviews.length > REVIEW_SCAN_LIMIT;
  const runs = reviews.slice(0, REVIEW_SCAN_LIMIT);
  const conclusions = { pass: 0, fail: 0, neutral: 0 };
  const ai = { ok: 0, failed: 0, off: 0 };
  const scannerRuns = new Map<string, number>();
  const prs = new Set<number>();
  let truncated = 0;
  for (const r of runs) {
    const d = (r.data ?? {}) as { conclusion?: string; ai?: string; scanners?: string[]; truncated?: boolean };
    if (r.prNumber != null) prs.add(r.prNumber);
    if (d.conclusion === "pass" || d.conclusion === "fail" || d.conclusion === "neutral") conclusions[d.conclusion]++;
    if (d.ai === "ok" || d.ai === "failed" || d.ai === "off") ai[d.ai]++;
    if (d.truncated) truncated++;
    for (const s of d.scanners ?? []) scannerRuns.set(s, (scannerRuns.get(s) ?? 0) + 1);
  }

  /* Merges and the fixes they verified */
  let merged = 0;
  let closedUnmerged = 0;
  let unverifiable = 0;
  let fixedVerified = 0;
  for (const c of closes) {
    const d = (c.data ?? {}) as { fixed?: number; note?: string };
    if (c.type === "pr_closed") {
      closedUnmerged++;
      continue;
    }
    merged++;
    fixedVerified += d.fixed ?? 0;
    if (d.note) unverifiable++;
  }

  /* Findings */
  const repoFindings = eq(mf.repositoryId, repositoryId);
  const [fresh, recurring, verdicts, aiOnly, feedback, added] = await Promise.all([
    db
      .select({
        source: mf.source,
        severity: mf.severity,
        filePath: mf.filePath,
        ruleId: mf.ruleId,
        cwe: mf.cwe,
        status: mf.status,
        introducedPrNumber: mf.introducedPrNumber,
      })
      .from(mf)
      .where(and(repoFindings, inWindow(mf.firstSeenAt)))
      .limit(FINDING_SCAN_LIMIT + 1),
    db
      .select({ n: count() })
      .from(mf)
      .where(and(repoFindings, gt(mf.recurrences, 0), gte(mf.lastSeenAt, from), lte(mf.lastSeenAt, to))),
    db
      .select({ verdict: mf.humanVerdict, n: count() })
      .from(mf)
      .where(and(repoFindings, gte(mf.humanVerdictAt, from), lte(mf.humanVerdictAt, to)))
      .groupBy(mf.humanVerdict),
    db
      .select({ n: count() })
      .from(mf)
      .where(
        and(repoFindings, eq(mf.aiVerdict, "false_positive"), isNull(mf.humanVerdict), gte(mf.lastSeenAt, from), lte(mf.lastSeenAt, to)),
      ),
    db
      .select({ target: schema.memoryFeedback.targetType, action: schema.memoryFeedback.action, n: count() })
      .from(schema.memoryFeedback)
      .where(
        and(
          eq(schema.memoryFeedback.repositoryId, repositoryId),
          gte(schema.memoryFeedback.createdAt, from),
          lte(schema.memoryFeedback.createdAt, to),
        ),
      )
      .groupBy(schema.memoryFeedback.targetType, schema.memoryFeedback.action),
    db
      .select({ type: mi.type, n: count() })
      .from(mi)
      .where(and(eq(mi.repositoryId, repositoryId), gte(mi.firstSeenAt, from), lte(mi.firstSeenAt, to)))
      .groupBy(mi.type),
  ]);
  const findingsCapped = fresh.length > FINDING_SCAN_LIMIT;
  const newFindings = fresh.slice(0, FINDING_SCAN_LIMIT);

  const bySeverity = Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as Record<Severity, number>;
  const bySource: Partial<Record<FindingSource, number>> = {};
  const areas = new Map<string, RewindArea>();
  let introducedByPr = 0;
  let stillOpen = 0;
  for (const f of newFindings) {
    bySeverity[f.severity]++;
    bySource[f.source] = (bySource[f.source] ?? 0) + 1;
    if (f.introducedPrNumber != null) introducedByPr++;
    if (f.status === "open") stillOpen++;
    const component = componentOf(f.filePath);
    const a = areas.get(component) ?? { component, findings: 0, highest: f.severity };
    a.findings++;
    if (SEVERITIES.indexOf(f.severity) < SEVERITIES.indexOf(a.highest)) a.highest = f.severity;
    areas.set(component, a);
  }

  const acted = (target: "item" | "finding", action: string) =>
    feedback.find((f) => f.target === target && f.action === action)?.n ?? 0;
  const addedByType = { convention: 0, architecture: 0, remediation: 0, recurring_pattern: 0 } as Record<MemoryItemType, number>;
  for (const a of added) addedByType[a.type] = a.n;

  /* Recurring patterns the period's new findings match */
  const tags = findingTags(newFindings);
  const patterns: MemoryRewind["patterns"] = [];
  if (tags.size) {
    const rows = await db
      .select({ id: mi.id, statement: mv.statement, scopePaths: mi.scopePaths, tags: mi.tags })
      .from(mi)
      .innerJoin(mv, and(eq(mv.itemId, mi.id), eq(mv.version, mi.currentVersion)))
      .where(and(eq(mi.repositoryId, repositoryId), eq(mi.type, "recurring_pattern"), eq(mi.status, "verified")))
      .orderBy(desc(mi.lastVerifiedAt))
      .limit(500);
    for (const r of rows) {
      if (patterns.length >= PATTERNS) break;
      if (r.tags.some((t) => tags.has(t.toUpperCase()))) patterns.push({ id: r.id, statement: r.statement, scopePaths: r.scopePaths });
    }
  }

  /* Caveats */
  const caveats: string[] = [];
  const pct = periodDays ? Math.round((coveredDays / periodDays) * 100) : 0;
  const complete = coveredDays >= periodDays - 1 / 24;
  if (!complete) {
    caveats.push(
      coveredDays === 0
        ? "Memory holds no data for this period: it was off, or its data was deleted."
        : `Memory holds data for ${pct}% of this period. Reviews outside it aren't counted.`,
    );
  }
  if (runs.length) {
    const partial = [...scannerRuns.entries()].filter(([, n]) => n < runs.length);
    if (partial.length) {
      caveats.push(
        `Not every review ran the same scanners (${partial
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([s, n]) => `${s} in ${n} of ${runs.length}`)
          .join(", ")}), so finding counts aren't comparable across the period.`,
      );
    }
  }
  if (ai.failed) caveats.push(`The AI review failed in ${ai.failed} review${ai.failed === 1 ? "" : "s"}.`);
  if (truncated) caveats.push(`${truncated} review${truncated === 1 ? "" : "s"} reported more findings than memory keeps per review.`);
  if (unverifiable) {
    caveats.push(
      `${unverifiable} merge${unverifiable === 1 ? "" : "s"} couldn't be checked for fixes: no completed review, or the merged commit wasn't the reviewed one.`,
    );
  }
  if (capped || findingsCapped) caveats.push("This period has more reviews or findings than one rewind reads; the counts are a lower bound.");
  caveats.push("Severities are each finding's latest. Counts describe what reviews reported, not what caused a change.");

  return {
    repository: repo.fullName,
    from: from.toISOString(),
    to: to.toISOString(),
    generatedAt: now.toISOString(),
    coverage: {
      periods: covered.map((p) => ({ from: p.from.toISOString(), to: p.to.toISOString() })),
      coveredDays: Math.round(coveredDays * 10) / 10,
      periodDays: Math.round(periodDays * 10) / 10,
      complete,
    },
    reviews: {
      runs: runs.length,
      pullRequests: prs.size,
      branchRuns: runs.filter((r) => r.prNumber == null).length,
      conclusions,
      ai,
      truncated,
      capped,
    },
    merges: { merged, closedUnmerged, unverifiable },
    findings: {
      new: newFindings.length,
      bySeverity,
      bySource: Object.fromEntries(FINDING_SOURCES.filter((s) => bySource[s]).map((s) => [s, bySource[s]])),
      introducedByPr,
      stillOpen,
      areas: [...areas.values()]
        .sort((a, b) => b.findings - a.findings || SEVERITIES.indexOf(a.highest) - SEVERITIES.indexOf(b.highest) || a.component.localeCompare(b.component))
        .slice(0, AREAS),
    },
    fixes: { verified: fixedVerified, byMaintainer: acted("finding", "accept_fix") },
    recurring: recurring[0]?.n ?? 0,
    verdicts: {
      maintainerFalsePositive: verdicts.find((v) => v.verdict === "false_positive")?.n ?? 0,
      maintainerConfirmed: verdicts.find((v) => v.verdict === "confirmed")?.n ?? 0,
      aiDismissedOnly: aiOnly[0]?.n ?? 0,
    },
    observations: {
      added: addedByType,
      confirmed: acted("item", "confirm"),
      corrected: acted("item", "correct"),
      rejected: acted("item", "reject"),
      archived: acted("item", "archive"),
    },
    patterns,
    caveats,
  };
}

/* -------------------------------- Markdown ------------------------------- */

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function rewindMarkdown(r: MemoryRewind): string {
  const f = r.findings;
  const out: string[] = [
    `# Rewind: ${r.repository}, ${isoDay(r.from)} to ${isoDay(r.to)}`,
    "",
    `Generated by OpenVScan on ${isoDay(r.generatedAt)} from its review records. Coverage: ${r.coverage.coveredDays} of ${r.coverage.periodDays} days${r.coverage.complete ? " (complete)" : ""}.`,
    "",
    "## Reviews",
    "",
    `- ${plural(r.reviews.pullRequests, "pull request")} reviewed, in ${plural(r.reviews.runs, "completed run")}${r.reviews.branchRuns ? ` (${plural(r.reviews.branchRuns, "branch run")})` : ""}.`,
    `- Checks: ${r.reviews.conclusions.pass} passed, ${r.reviews.conclusions.fail} failed, ${r.reviews.conclusions.neutral} neutral.`,
    `- AI review: ${r.reviews.ai.ok} ran, ${r.reviews.ai.failed} failed, ${r.reviews.ai.off} without one.`,
    `- ${plural(r.merges.merged, "pull request")} merged, ${r.merges.closedUnmerged} closed without merging.`,
    "",
    "## Findings",
    "",
    `- ${plural(f.new, "new distinct finding")} (by fingerprint)${
      f.new
        ? `: ${SEVERITIES.filter((s) => f.bySeverity[s])
            .map((s) => `${f.bySeverity[s]} ${s}`)
            .join(", ")}`
        : ""
    }.`,
  ];
  if (f.new) {
    out.push(
      `- ${f.introducedByPr} sat on lines a pull request changed; ${f.stillOpen} ${f.stillOpen === 1 ? "is" : "are"} still open.`,
      `- By source: ${Object.entries(f.bySource)
        .map(([s, n]) => `${s} ${n}`)
        .join(", ")}.`,
    );
  }
  out.push(
    `- Fixed: ${r.fixes.verified} verified by a merged pull request, ${r.fixes.byMaintainer} marked fixed by a maintainer.`,
    `- ${plural(r.recurring, "finding")} that had come back after a fix ${r.recurring === 1 ? "was" : "were"} reported.`,
    `- Verdicts: a maintainer marked ${r.verdicts.maintainerFalsePositive} as false positives and confirmed ${r.verdicts.maintainerConfirmed} as real. The AI called ${r.verdicts.aiDismissedOnly} false positives that no maintainer has ruled on.`,
  );
  if (f.areas.length) {
    out.push("", "| Area | New findings | Highest |", "| --- | --- | --- |");
    for (const a of f.areas) out.push(`| \`${a.component.replace(/`/g, "")}\` | ${a.findings} | ${a.highest} |`);
  }
  const added = (Object.entries(r.observations.added) as [MemoryItemType, number][]).filter(([, n]) => n);
  out.push(
    "",
    "## Observations",
    "",
    `- Recorded: ${added.length ? added.map(([t, n]) => `${n} ${MEMORY_ITEM_TYPE_INFO[t].plural.toLowerCase()}`).join(", ") : "none"}.`,
    `- Maintainers confirmed ${r.observations.confirmed}, corrected ${r.observations.corrected}, rejected ${r.observations.rejected} and archived ${r.observations.archived}.`,
  );
  if (r.patterns.length) {
    out.push("", "## Worth preventing", "", "Recurring patterns this period's new findings match:", "");
    for (const p of r.patterns) {
      out.push(`- ${mdText(p.statement)}${p.scopePaths.length ? ` (${p.scopePaths.map((s) => `\`${s.replace(/`/g, "")}\``).join(", ")})` : ""}`);
    }
  }
  out.push("", "## Keep in mind", "", ...r.caveats.map((c) => `- ${c}`));
  return `${out.join("\n")}\n`;
}
