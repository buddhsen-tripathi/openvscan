import {
  type AiVerdict,
  type FindingSource,
  matchesPath,
  type ScannerStat,
  SEVERITIES,
  type Severity,
} from "@openvscan/core";

/**
 * Pure decisions behind repository memory, kept apart from the database so
 * they can be tested on their own.
 */

/** The fields of a stored finding that memory keeps. */
export interface RunFinding {
  fingerprint: string;
  source: FindingSource;
  ruleId: string | null;
  cwe: string | null;
  title: string;
  severity: Severity;
  filePath: string | null;
  inDiff: boolean;
  aiVerdict: AiVerdict | null;
}

/** Most findings one review adds to memory; the most severe are kept. */
export const MEMORY_FINDINGS_PER_RUN = 400;

const rank = (s: Severity) => SEVERITIES.indexOf(s);

/**
 * One entry per fingerprint. A run can report the same fingerprint twice
 * (two lines of one rule in a file); keep the worst severity, and count it
 * as in the diff if either was.
 */
export function collapseRunFindings(findings: readonly RunFinding[]): RunFinding[] {
  const byFp = new Map<string, RunFinding>();
  for (const f of findings) {
    const seen = byFp.get(f.fingerprint);
    if (!seen) {
      byFp.set(f.fingerprint, { ...f });
      continue;
    }
    if (rank(f.severity) < rank(seen.severity)) {
      seen.severity = f.severity;
      seen.title = f.title;
    }
    seen.inDiff ||= f.inDiff;
    seen.aiVerdict ??= f.aiVerdict;
  }
  return [...byFp.values()]
    .sort((a, b) => rank(a.severity) - rank(b.severity))
    .slice(0, MEMORY_FINDINGS_PER_RUN);
}

/** What an earlier review of the pull request reported. */
export interface EarlierFinding {
  fingerprint: string;
  source: FindingSource;
  filePath: string | null;
}

/** The pull request's last completed review, of the commit that merged. */
export interface FinalReview {
  fingerprints: ReadonlySet<string>;
  scannerStats: Record<string, ScannerStat> | null;
  ignorePaths: readonly string[];
}

/**
 * Findings a merged pull request fixed: reported by an earlier review of it,
 * and gone from the final review although the scanner that found them ran
 * cleanly there, on the commit that merged. A finding that merely went
 * missing doesn't count:
 * - AI findings: the model's output varies from run to run.
 * - The scanner failed or was skipped in the final review.
 * - The file is ignored by the final review's settings.
 */
export function fixedByMerge(earlier: readonly EarlierFinding[], final: FinalReview): string[] {
  const out = new Set<string>();
  for (const f of earlier) {
    if (final.fingerprints.has(f.fingerprint)) continue;
    if (f.source === "ai") continue;
    if (final.scannerStats?.[f.source]?.status !== "ok") continue;
    if (f.filePath && final.ignorePaths.length && matchesPath(f.filePath, final.ignorePaths)) continue;
    out.add(f.fingerprint);
  }
  return [...out];
}

/**
 * Coverage from the enable/disable journal: the periods memory was on,
 * oldest first. An open period ends at `null`.
 */
export function coveragePeriods(
  events: readonly { type: "memory_enabled" | "memory_disabled"; observedAt: Date }[],
): { from: Date; to: Date | null }[] {
  const out: { from: Date; to: Date | null }[] = [];
  const sorted = [...events].sort((a, b) => a.observedAt.getTime() - b.observedAt.getTime());
  for (const e of sorted) {
    const open = out.at(-1);
    if (e.type === "memory_enabled") {
      if (!open || open.to) out.push({ from: e.observedAt, to: null });
    } else if (open && !open.to) {
      open.to = e.observedAt;
    }
  }
  return out;
}
