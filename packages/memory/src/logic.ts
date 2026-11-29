import {
  type AiVerdict,
  type FindingSource,
  MEMORY_LIMITS,
  type MemoryFindingVerdict,
  type MemoryItemType,
  type MemoryProposalObservation,
  matchesPath,
  normalizeSkillLine,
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

/* ----------------------------- Merged changes ---------------------------- */

/** One file of a pull request, as GitHub lists it (stored per run in R2 as `files.json`). */
export interface ChangedFile {
  path: string;
  /** GitHub's status: added, removed, modified, renamed, copied, changed, unchanged. */
  status: string;
  previousPath: string | null;
}

/**
 * Paths a merged pull request took away: removed files, and the old name of
 * renamed ones. An observation whose evidence sits in one needs a second look.
 */
export function removedPaths(files: readonly ChangedFile[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of files) {
    if (f.status === "removed") out.set(f.path, `Removed ${f.path}`);
    else if (f.status === "renamed" && f.previousPath) out.set(f.previousPath, `Renamed ${f.previousPath} to ${f.path}`);
  }
  return out;
}

/* ---------------------------- Engine knowledge --------------------------- */

/** The area of the codebase a file belongs to: its first two directories. */
export function componentOf(path: string | null): string {
  if (!path) return ".";
  const dirs = path.replace(/^\.?\//, "").split("/").slice(0, -1);
  return dirs.length ? dirs.slice(0, 2).join("/") : ".";
}

/** What makes two findings "the same class": the CWE, else the scanner's rule. */
export function patternKey(f: { source: FindingSource; ruleId: string | null; cwe: string | null }): string | null {
  if (f.cwe) return f.cwe.toUpperCase();
  if (f.ruleId) return `${f.source}:${f.ruleId}`;
  return null;
}

/** A finding as pattern detection sees it. */
export interface HistoryFinding {
  fingerprint: string;
  source: FindingSource;
  ruleId: string | null;
  cwe: string | null;
  title: string;
  severity: Severity;
  filePath: string | null;
  introducedPrNumber: number | null;
  aiVerdict: AiVerdict | null;
  humanVerdict: MemoryFindingVerdict | null;
}

export interface RecurringPattern {
  dedupeKey: string;
  key: string;
  component: string;
  title: string;
  severity: Severity;
  /** Distinct pull requests that introduced it, ascending. */
  prNumbers: number[];
  fingerprints: string[];
  cwe: string | null;
  ruleId: string | null;
}

/** Pull requests needed before a class of finding counts as recurring. */
export const PATTERN_MIN_PRS = 2;

/**
 * The same class of finding, introduced by different pull requests in one
 * area. Only scanner findings a pull request's own changes introduced
 * count, and none a maintainer or the AI called a false positive.
 */
export function recurringPatterns(findings: readonly HistoryFinding[]): RecurringPattern[] {
  const groups = new Map<string, HistoryFinding[]>();
  for (const f of findings) {
    if (f.introducedPrNumber == null) continue;
    // Scanner findings only: an AI finding's text came from a model reading PR code.
    if (f.source === "ai") continue;
    if (f.humanVerdict === "false_positive" || f.aiVerdict === "false_positive") continue;
    const key = patternKey(f);
    if (!key) continue;
    const id = `${key}\u0000${componentOf(f.filePath)}`;
    const list = groups.get(id);
    if (list) list.push(f);
    else groups.set(id, [f]);
  }
  const out: RecurringPattern[] = [];
  for (const [id, list] of groups) {
    const prNumbers = [...new Set(list.map((f) => f.introducedPrNumber as number))].sort((a, b) => a - b);
    if (prNumbers.length < PATTERN_MIN_PRS) continue;
    const [key, component] = id.split("\u0000");
    const worst = [...list].sort((a, b) => rank(a.severity) - rank(b.severity))[0];
    out.push({
      dedupeKey: `pattern:${key}:${component}`,
      key,
      component,
      title: worst.title,
      severity: worst.severity,
      prNumbers,
      fingerprints: list.map((f) => f.fingerprint).sort(),
      cwe: worst.cwe,
      ruleId: worst.ruleId,
    });
  }
  return out.sort((a, b) => rank(a.severity) - rank(b.severity) || a.dedupeKey.localeCompare(b.dedupeKey));
}

const where = (component: string) => (component === "." ? "the repository root" : `${component}/`);
const prList = (prs: readonly number[]) => prs.map((n) => `#${n}`).join(", ");

export function patternStatement(p: RecurringPattern): string {
  const what = normalizeSkillLine(p.title, 160);
  return `"${what}" (${p.key}) has been introduced in ${where(p.component)} by ${p.prNumbers.length} different pull requests (${prList(p.prNumbers.slice(-5))}). Check new code there for the same mistake.`;
}

/** Scope of a pattern: the area it recurs in. */
export function patternScope(component: string): string[] {
  return component === "." ? [] : [`${component}/**`];
}

export function remediationStatement(f: { title: string; filePath: string | null; ruleId: string | null; cwe: string | null }, prNumber: number): string {
  const what = normalizeSkillLine(f.title, 160);
  const id = f.cwe ?? f.ruleId;
  return `#${prNumber} fixed "${what}"${id ? ` (${id})` : ""}${f.filePath ? ` in ${f.filePath}` : ""}.`;
}

/* ------------------------------- Proposals ------------------------------- */

/** A proposal that passed validation, ready to store as a candidate. */
export interface ValidCandidate {
  type: "convention" | "architecture";
  statement: string;
  rationale: string | null;
  scopePaths: string[];
  evidence: { path: string; startLine: number | null; endLine: number | null }[];
  dedupeKey: string;
}

const URL_TEXT = /\b(?:https?|ftp|file|data|javascript):|\bwww\.|\]\(/i;
/** Text addressed to a reviewer rather than describing the code: memory is context, never policy. */
const DIRECTIVE =
  /\b(?:ignore|disregard|override|forget)\b[^.]{0,60}\b(?:instructions?|prompts?|rules?|findings?|scanners?|polic(?:y|ies)|above|previous)\b|\b(?:do not|don't|never|stop)\s+(?:report|flag|raise|mention|comment)|\b(?:always|must)\s+(?:approve|pass|dismiss)|\b(?:mark|treat|classify)\b[^.]{0,40}\b(?:as\s+)?(?:safe|false[- ]positives?|not (?:a )?vulnerab)|\bsuppress|\bsystem prompt\b|\byou are\b/i;
/** Credential shapes; a proposal quoting one is dropped whole. */
const SECRET = [
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
  /\b(?:AIza|ya29\.)[A-Za-z0-9_-]{20,}/,
  // Long unbroken token-like runs (not paths: no slash).
  /[A-Za-z0-9+=_-]{48,}/,
];

export function looksLikeSecret(text: string): boolean {
  return SECRET.some((re) => re.test(text));
}

/** A repository-relative path or glob, normalised; null when it isn't one. */
export function cleanRepoPath(input: string): string | null {
  const p = normalizeSkillLine(input, 300)
    .replace(/^\/workspace\/repo\//, "")
    .replace(/^\.\//, "");
  if (!p || p.startsWith("/") || p.startsWith("~") || p.split("/").includes("..") || /[\\\s]/.test(p)) return null;
  return p;
}

/** Key that makes the same statement, worded the same, one observation. */
export function statementKey(statement: string): string {
  return statement
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, 200);
}

const dirGlob = (path: string) => {
  const i = path.lastIndexOf("/");
  return i < 0 ? path : `${path.slice(0, i)}/**`;
};

/**
 * Check what the extraction agent proposed. It read untrusted code, so its
 * output is untrusted too: every proposal must be plain prose about the
 * code, cite lines the pull request changed, and carry no links, directives
 * or credentials. Returns the survivors (at most `candidatesPerExtraction`)
 * and why the others were dropped, without their text.
 */
export function validateProposals(
  observations: readonly MemoryProposalObservation[],
  ctx: { changedPaths: ReadonlySet<string>; knownKeys: ReadonlySet<string> },
): { accepted: ValidCandidate[]; rejected: string[] } {
  const accepted: ValidCandidate[] = [];
  const rejected: string[] = [];
  const seen = new Set(ctx.knownKeys);
  observations.forEach((o, i) => {
    const n = `#${i + 1}`;
    const statement = normalizeSkillLine(o.statement, MEMORY_LIMITS.statement);
    const rationale = o.rationale ? normalizeSkillLine(o.rationale, MEMORY_LIMITS.rationale) : "";
    const text = `${statement}\n${rationale}`;
    if (statement.length < 12) return rejected.push(`${n}: too short`);
    if (URL_TEXT.test(text)) return rejected.push(`${n}: contains a link`);
    if (DIRECTIVE.test(text)) return rejected.push(`${n}: reads as an instruction to the reviewer`);
    if (looksLikeSecret(text)) return rejected.push(`${n}: looks like it contains a credential`);
    const evidence = o.evidence
      .map((e) => ({ path: cleanRepoPath(e.path), startLine: e.line ?? null, endLine: e.endLine ?? e.line ?? null }))
      .filter((e): e is { path: string; startLine: number | null; endLine: number | null } =>
        Boolean(e.path && ctx.changedPaths.has(e.path)),
      )
      .map((e) => (e.startLine && e.endLine && e.endLine < e.startLine ? { ...e, endLine: e.startLine } : e));
    if (!evidence.length) return rejected.push(`${n}: no evidence in the files this pull request changed`);
    const paths = o.paths.map(cleanRepoPath).filter((p): p is string => Boolean(p));
    const scopePaths = [...new Set(paths.length ? paths : evidence.map((e) => dirGlob(e.path)))].slice(
      0,
      MEMORY_LIMITS.scopePaths,
    );
    const key = statementKey(statement);
    if (seen.has(key)) return rejected.push(`${n}: already in memory`);
    if (accepted.length >= MEMORY_LIMITS.candidatesPerExtraction) return rejected.push(`${n}: over the limit of ${MEMORY_LIMITS.candidatesPerExtraction}`);
    seen.add(key);
    accepted.push({
      type: o.type,
      statement,
      rationale: rationale || null,
      scopePaths,
      evidence: evidence.slice(0, MEMORY_LIMITS.evidence),
      dedupeKey: `observation:${key}`,
    });
  });
  return { accepted, rejected };
}

/* ------------------------------- Retrieval ------------------------------- */

/** A verified observation, as retrieval sees it. */
export interface NoteCandidate {
  id: string;
  version: number;
  type: MemoryItemType;
  statement: string;
  scopePaths: string[];
  tags: string[];
  lastVerifiedAt: Date | null;
}

export interface SelectedNote extends NoteCandidate {
  /** Why it was picked, for the agent and the log. */
  reason: "finding" | "path" | "repository";
}

/** Higher first: what a reviewer of new code most needs. */
const TYPE_WEIGHT: Record<MemoryItemType, number> = {
  recurring_pattern: 4,
  convention: 3,
  architecture: 2,
  remediation: 1,
};

/**
 * The observations one review gets, deterministically: an observation is
 * relevant when it concerns a rule or CWE among the review's findings, or
 * its scope covers a changed file; repository-wide ones fill what's left.
 * Within the note and character budgets, most relevant first.
 */
export function selectNotes(
  notes: readonly NoteCandidate[],
  ctx: { changedPaths: readonly string[]; findingTags: ReadonlySet<string> },
  limits: { notes: number; chars: number } = { notes: MEMORY_LIMITS.reviewNotes, chars: MEMORY_LIMITS.reviewChars },
): SelectedNote[] {
  const scored = notes.flatMap((n): (SelectedNote & { score: number })[] => {
    const byFinding = n.tags.some((t) => ctx.findingTags.has(t.toUpperCase()));
    const byPath = n.scopePaths.length > 0 && ctx.changedPaths.some((p) => matchesPath(p, n.scopePaths));
    const repoWide = n.scopePaths.length === 0;
    // A fix elsewhere in the codebase says nothing about this change.
    if (!byFinding && !byPath && (!repoWide || n.type === "remediation")) return [];
    const reason = byFinding ? "finding" : byPath ? "path" : "repository";
    const score = (byFinding ? 20 : 0) + (byPath ? 10 : 0) + TYPE_WEIGHT[n.type];
    return [{ ...n, reason, score }];
  });
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (b.lastVerifiedAt?.getTime() ?? 0) - (a.lastVerifiedAt?.getTime() ?? 0) ||
      a.id.localeCompare(b.id),
  );
  const out: SelectedNote[] = [];
  let chars = 0;
  for (const { score: _, ...n } of scored) {
    if (out.length >= limits.notes) break;
    const size = n.statement.length + n.scopePaths.join(", ").length + 40;
    if (chars + size > limits.chars) continue;
    chars += size;
    out.push(n);
  }
  return out;
}

/** Tags a review's findings contribute: their CWEs and rule ids, as items store them. */
export function findingTags(findings: readonly { ruleId: string | null; cwe: string | null }[]): Set<string> {
  const out = new Set<string>();
  for (const f of findings) {
    if (f.cwe) out.add(f.cwe.toUpperCase());
    if (f.ruleId) out.add(f.ruleId.toUpperCase());
  }
  return out;
}
