import {
  MEMORY_ITEM_TYPE_INFO,
  MEMORY_LIMITS,
  type MemoryEvidenceKind,
  type MemoryEvidenceRelation,
  type MemoryItemType,
  type MemoryProducer,
  SEVERITIES,
  type Severity,
} from "@openvscan/core";
import * as schema from "@openvscan/db";
import { chunk } from "@openvscan/db";
import { and, count, desc, eq, gt, inArray, isNull, lte, max, ne, or } from "drizzle-orm";
import type { MemoryDb } from "./db";
import { componentOf, coveragePeriods } from "./logic";

/**
 * A snapshot: what memory holds about a repository at one moment, for people
 * and coding agents to read. A view over verified observations and the
 * finding history, built without a model. Like memory itself it is context,
 * never policy.
 *
 * As of a past date it leaves out every observation, edit, piece of evidence
 * and finding recorded after it. Observation statuses (verified, stale) are
 * today's: their changes aren't versioned.
 */

const mi = schema.memoryItem;
const mv = schema.memoryVersion;
const me = schema.memoryEvidence;
const mf = schema.memoryFinding;

/** Who the observation rests on. */
export type SnapshotBasis =
  /** The engine established it from its own records (a verified fix, a recurring pattern). */
  | "engine"
  /** A maintainer wrote it. */
  | "maintainer"
  /** The agent proposed it and a maintainer confirmed it. */
  | "agent_confirmed";

export const SNAPSHOT_BASIS_LABEL: Record<SnapshotBasis, string> = {
  engine: "Established by OpenVScan",
  maintainer: "Written by a maintainer",
  agent_confirmed: "Proposed by the agent, confirmed by a maintainer",
};

export interface SnapshotEvidence {
  kind: MemoryEvidenceKind;
  relation: MemoryEvidenceRelation;
  prNumber: number | null;
  commitSha: string | null;
  path: string | null;
  startLine: number | null;
  endLine: number | null;
  note: string | null;
  /** Where to read it on GitHub, when it has an address. */
  url: string | null;
}

export interface SnapshotNote {
  id: string;
  type: MemoryItemType;
  /** `stale`: something it cites changed; it needs a maintainer's look. */
  status: "verified" | "stale";
  basis: SnapshotBasis;
  version: number;
  statement: string;
  rationale: string | null;
  scopePaths: string[];
  tags: string[];
  since: string;
  lastVerifiedAt: string | null;
  evidence: SnapshotEvidence[];
}

export interface SnapshotArea {
  component: string;
  open: number;
  highest: Severity;
}

export interface MemorySnapshot {
  repository: string;
  /** The moment it describes (ISO). */
  asOf: string;
  /** Built for a past date rather than now. */
  historical: boolean;
  generatedAt: string;
  enabled: boolean;
  coverage: { from: string; to: string | null }[];
  /** Verified observations by kind, newest first. */
  notes: Record<MemoryItemType, SnapshotNote[]>;
  /** Verified observations past the per-kind cap, not listed. */
  omitted: Record<MemoryItemType, number>;
  /** Stale observations: unresolved questions for a maintainer. */
  needsReview: SnapshotNote[];
  /** Agent proposals nobody has reviewed yet (never shown to a reviewer); null for a past date. */
  unreviewed: number | null;
  findings: {
    open: number;
    bySeverity: Record<Severity, number>;
    /** Where the open findings sit, by top two directories, most first. */
    areas: SnapshotArea[];
    /** Resolved findings: fixed by a merge the engine checked, or marked fixed by a maintainer. */
    fixedVerified: number;
    fixedByMaintainer: number;
    /** Distinct findings that came back after a fix at least once. */
    recurring: number;
    /** Open findings a maintainer marked as a false positive (still reported, still counted). */
    maintainerFalsePositives: number;
  };
}

/** Open findings read to place them in areas. */
const AREA_SCAN_LIMIT = 5000;
const AREAS = 10;
/** Most observations considered before the per-kind caps. */
const ITEM_SCAN_LIMIT = 2000;

/* --------------------------------- Links --------------------------------- */

export function evidenceUrl(
  fullName: string,
  e: { kind: MemoryEvidenceKind; prNumber: number | null; commitSha: string | null; path: string | null; startLine: number | null; endLine: number | null },
): string | null {
  const base = `https://github.com/${fullName}`;
  if (e.kind === "pull_request" && e.prNumber) return `${base}/pull/${e.prNumber}`;
  if (e.kind === "commit" && e.commitSha) return `${base}/commit/${e.commitSha}`;
  if (e.kind === "file" && e.path) {
    const lines = e.startLine ? `#L${e.startLine}${e.endLine && e.endLine !== e.startLine ? `-L${e.endLine}` : ""}` : "";
    const path = e.path.split("/").map(encodeURIComponent).join("/");
    return `${base}/blob/${e.commitSha ?? "HEAD"}/${path}${lines}`;
  }
  if (e.prNumber) return `${base}/pull/${e.prNumber}`;
  return null;
}

const basisOf = (producer: MemoryProducer): SnapshotBasis =>
  producer === "engine" ? "engine" : producer === "maintainer" ? "maintainer" : "agent_confirmed";

const emptyBySeverity = (): Record<Severity, number> =>
  Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as Record<Severity, number>;

const emptyByType = <T>(make: () => T): Record<MemoryItemType, T> => ({
  convention: make(),
  architecture: make(),
  remediation: make(),
  recurring_pattern: make(),
});

/* -------------------------------- Builder -------------------------------- */

export async function buildSnapshot(
  db: MemoryDb,
  repositoryId: string,
  opts: { asOf?: Date; now?: Date } = {},
): Promise<MemorySnapshot> {
  const now = opts.now ?? new Date();
  const asOf = opts.asOf && opts.asOf < now ? opts.asOf : now;
  const historical = asOf < now;

  const repo = await db.query.repository.findFirst({
    where: eq(schema.repository.id, repositoryId),
    columns: { fullName: true },
  });
  if (!repo) throw new Error("Repository not found");

  const [settings, toggles, items] = await Promise.all([
    db.query.memorySettings.findFirst({ where: eq(schema.memorySettings.repositoryId, repositoryId) }),
    db
      .select({ type: schema.memoryEvent.type, observedAt: schema.memoryEvent.observedAt })
      .from(schema.memoryEvent)
      .where(
        and(
          eq(schema.memoryEvent.repositoryId, repositoryId),
          inArray(schema.memoryEvent.type, ["memory_enabled", "memory_disabled"]),
          lte(schema.memoryEvent.observedAt, asOf),
        ),
      ),
    db
      .select({
        id: mi.id,
        type: mi.type,
        status: mi.status,
        scopePaths: mi.scopePaths,
        tags: mi.tags,
        firstSeenAt: mi.firstSeenAt,
        lastVerifiedAt: mi.lastVerifiedAt,
      })
      .from(mi)
      .where(and(eq(mi.repositoryId, repositoryId), inArray(mi.status, ["verified", "stale", "candidate"]), lte(mi.firstSeenAt, asOf)))
      .orderBy(desc(mi.firstSeenAt))
      .limit(ITEM_SCAN_LIMIT),
  ]);

  // Today's count: what was waiting at a past date isn't recorded.
  const unreviewed = historical ? null : items.filter((i) => i.status === "candidate").length;
  const listed = items.filter((i): i is typeof i & { status: "verified" | "stale" } => i.status !== "candidate");
  const counts = emptyByType(() => 0);
  const keep = listed.filter((i) => {
    if (i.status === "stale") return true;
    const cap = i.type === "remediation" ? MEMORY_LIMITS.snapshotFixes : MEMORY_LIMITS.snapshotNotes;
    return ++counts[i.type] <= cap;
  });

  // The text each one had at `asOf`: its latest version written by then. Version 1 counts
  // from the observation's first sighting (an import writes it later than that).
  const versions = new Map<string, typeof mv.$inferSelect>();
  const evidence = new Map<string, (typeof me.$inferSelect)[]>();
  const confirmed = new Set<string>();
  for (const ids of chunk(
    keep.map((i) => i.id),
    90,
  )) {
    const [vs, ev, fb] = await Promise.all([
      db.select().from(mv).where(inArray(mv.itemId, ids)),
      db.select().from(me).where(inArray(me.itemId, ids)).orderBy(me.createdAt),
      historical
        ? db
            .selectDistinct({ id: schema.memoryFeedback.targetId })
            .from(schema.memoryFeedback)
            .where(
              and(
                eq(schema.memoryFeedback.targetType, "item"),
                inArray(schema.memoryFeedback.targetId, ids),
                eq(schema.memoryFeedback.action, "confirm"),
                lte(schema.memoryFeedback.createdAt, asOf),
              ),
            )
        : Promise.resolve([]),
    ]);
    for (const v of vs) {
      if (v.version > 1 && v.createdAt > asOf) continue;
      const prev = versions.get(v.itemId);
      if (!prev || v.version > prev.version) versions.set(v.itemId, v);
    }
    for (const e of ev) {
      const list = evidence.get(e.itemId) ?? [];
      list.push(e);
      evidence.set(e.itemId, list);
    }
    for (const f of fb) confirmed.add(f.id);
  }

  const notes = emptyByType<SnapshotNote[]>(() => []);
  const needsReview: SnapshotNote[] = [];
  for (const i of keep) {
    const v = versions.get(i.id);
    if (!v) continue;
    // An agent's proposal counts from the first time a maintainer confirmed it.
    if (historical && v.producer === "agent" && !confirmed.has(i.id)) continue;
    const note: SnapshotNote = {
      id: i.id,
      type: i.type,
      status: i.status,
      basis: basisOf(v.producer),
      version: v.version,
      statement: v.statement,
      rationale: v.rationale,
      scopePaths: i.scopePaths,
      tags: i.tags,
      since: i.firstSeenAt.toISOString(),
      lastVerifiedAt: i.lastVerifiedAt && i.lastVerifiedAt <= asOf ? i.lastVerifiedAt.toISOString() : null,
      evidence: (evidence.get(i.id) ?? [])
        .filter((e) => e.version <= v.version)
        .map((e) => ({
          kind: e.kind,
          relation: e.relation,
          prNumber: e.prNumber,
          commitSha: e.commitSha,
          path: e.path,
          startLine: e.startLine,
          endLine: e.endLine,
          note: e.note,
          url: evidenceUrl(repo.fullName, e),
        })),
    };
    if (i.status === "stale") needsReview.push(note);
    else notes[i.type].push(note);
  }
  const omitted = emptyByType(() => 0);
  for (const type of Object.keys(omitted) as MemoryItemType[]) {
    const cap = type === "remediation" ? MEMORY_LIMITS.snapshotFixes : MEMORY_LIMITS.snapshotNotes;
    omitted[type] = Math.max(0, counts[type] - cap);
  }

  return {
    repository: repo.fullName,
    asOf: asOf.toISOString(),
    historical,
    generatedAt: now.toISOString(),
    enabled: Boolean(settings?.enabled),
    coverage: coveragePeriods(toggles as { type: "memory_enabled" | "memory_disabled"; observedAt: Date }[]).map((p) => ({
      from: p.from.toISOString(),
      to: p.to ? p.to.toISOString() : null,
    })),
    notes,
    omitted,
    needsReview,
    unreviewed,
    findings: await findingSummary(db, repositoryId, asOf, historical),
  };
}

async function findingSummary(
  db: MemoryDb,
  repositoryId: string,
  asOf: Date,
  historical: boolean,
): Promise<MemorySnapshot["findings"]> {
  const seen = and(eq(mf.repositoryId, repositoryId), lte(mf.firstSeenAt, asOf));
  // Open at `asOf`: seen by then and not resolved by then.
  const openThen = and(seen, or(ne(mf.status, "resolved"), isNull(mf.resolvedAt), gt(mf.resolvedAt, asOf)));
  const [rows, resolvedRows, recurringRows] = await Promise.all([
    db
      .select({
        fingerprint: mf.fingerprint,
        severity: mf.severity,
        filePath: mf.filePath,
        status: mf.status,
        resolution: mf.resolution,
        resolvedAt: mf.resolvedAt,
        humanVerdict: mf.humanVerdict,
        humanVerdictAt: mf.humanVerdictAt,
      })
      .from(mf)
      .where(openThen)
      .orderBy(desc(mf.lastSeenAt))
      .limit(AREA_SCAN_LIMIT),
    db
      .select({ resolution: mf.resolution, n: count() })
      .from(mf)
      .where(and(seen, eq(mf.status, "resolved"), lte(mf.resolvedAt, asOf)))
      .groupBy(mf.resolution),
    db
      .select({ n: count() })
      .from(mf)
      .where(and(seen, gt(mf.recurrences, 0), lte(mf.lastSeenAt, asOf))),
  ]);
  const resolvedBy = { fixed_in_pr: 0, maintainer_confirmed: 0 };
  for (const r of resolvedRows) if (r.resolution) resolvedBy[r.resolution] += r.n;

  // Fixed before `asOf` and open today: it came back, but maybe only after `asOf`. It was
  // open then only if a review by then reported it after the fix.
  let open = rows;
  if (historical) {
    const reopened = rows.filter((r) => r.status === "open" && r.resolvedAt && r.resolvedAt <= asOf);
    const lastReported = new Map<string, Date>();
    for (const fps of chunk(
      reopened.map((r) => r.fingerprint),
      90,
    )) {
      const seenBy = await db
        .select({ fingerprint: schema.finding.fingerprint, at: max(schema.run.completedAt) })
        .from(schema.finding)
        .innerJoin(schema.run, eq(schema.run.id, schema.finding.runId))
        .where(
          and(
            eq(schema.run.repositoryId, repositoryId),
            eq(schema.run.status, "completed"),
            lte(schema.run.completedAt, asOf),
            inArray(schema.finding.fingerprint, fps),
          ),
        )
        .groupBy(schema.finding.fingerprint);
      for (const r of seenBy) if (r.at) lastReported.set(r.fingerprint, r.at);
    }
    open = rows.filter((r) => {
      if (r.status !== "open" || !r.resolvedAt || r.resolvedAt > asOf) return true;
      const at = lastReported.get(r.fingerprint);
      if (at && at > r.resolvedAt) return true;
      if (r.resolution) resolvedBy[r.resolution]++;
      return false;
    });
  }

  const bySeverity = emptyBySeverity();
  const areas = new Map<string, SnapshotArea>();
  let maintainerFalsePositives = 0;
  for (const f of open) {
    bySeverity[f.severity]++;
    if (f.humanVerdict === "false_positive" && f.humanVerdictAt && f.humanVerdictAt <= asOf) maintainerFalsePositives++;
    const component = componentOf(f.filePath);
    const a = areas.get(component) ?? { component, open: 0, highest: f.severity };
    a.open++;
    if (SEVERITIES.indexOf(f.severity) < SEVERITIES.indexOf(a.highest)) a.highest = f.severity;
    areas.set(component, a);
  }
  return {
    open: open.length,
    bySeverity,
    areas: [...areas.values()]
      .sort((a, b) => b.open - a.open || SEVERITIES.indexOf(a.highest) - SEVERITIES.indexOf(b.highest) || a.component.localeCompare(b.component))
      .slice(0, AREAS),
    fixedVerified: resolvedBy.fixed_in_pr,
    fixedByMaintainer: resolvedBy.maintainer_confirmed,
    recurring: recurringRows[0]?.n ?? 0,
    maintainerFalsePositives,
  };
}

/* -------------------------------- Markdown ------------------------------- */

export const isoDay = (iso: string | Date) => new Date(iso).toISOString().slice(0, 10);

/** One line of plain text: no HTML, no line breaks. */
export const mdText = (s: string) =>
  s
    .replace(/[\r\n]+/g, " ")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .trim();

function evidenceLabel(e: SnapshotEvidence): string {
  const what =
    e.kind === "pull_request" && e.prNumber
      ? `#${e.prNumber}`
      : e.kind === "commit" && e.commitSha
        ? e.commitSha.slice(0, 7)
        : e.kind === "file" && e.path
          ? `${e.path}${e.startLine ? `:${e.startLine}${e.endLine && e.endLine !== e.startLine ? `-${e.endLine}` : ""}` : ""}`
          : e.kind === "finding"
            ? "a finding"
            : e.kind;
  const text = e.url ? `[${mdText(what)}](${e.url})` : mdText(what);
  return e.relation === "contradicts" ? `${text} (contradicts)` : text;
}

export function noteMarkdown(n: SnapshotNote): string {
  const lines = [`- ${mdText(n.statement)}`];
  const meta = [SNAPSHOT_BASIS_LABEL[n.basis], `since ${isoDay(n.since)}`];
  if (n.scopePaths.length) meta.push(`applies to ${n.scopePaths.map((p) => `\`${p.replace(/`/g, "")}\``).join(", ")}`);
  lines.push(`  - ${meta.join(" · ")}`);
  if (n.rationale) lines.push(`  - Why: ${mdText(n.rationale)}`);
  if (n.evidence.length) lines.push(`  - Evidence: ${n.evidence.map(evidenceLabel).join(", ")}`);
  return lines.join("\n");
}

const SECTIONS: { type: MemoryItemType; title: string; empty: string }[] = [
  { type: "convention", title: "Security conventions", empty: "None recorded." },
  { type: "architecture", title: "Architecture", empty: "None recorded." },
  { type: "recurring_pattern", title: "Recurring patterns", empty: "None found." },
  { type: "remediation", title: "Recent fixes", empty: "None recorded." },
];

export function snapshotMarkdown(s: MemorySnapshot): string {
  const out: string[] = [
    `# Repository memory: ${s.repository}`,
    "",
    `Snapshot as of ${isoDay(s.asOf)}${s.historical ? ` (generated ${isoDay(s.generatedAt)}; observation statuses are current)` : ""}.`,
    "Built by OpenVScan from maintainer-confirmed observations and its own review records. It is context, not policy: it does not change how a review decides.",
    "",
    `Coverage: ${
      s.coverage.length
        ? s.coverage.map((p) => `${isoDay(p.from)} to ${p.to ? isoDay(p.to) : "now"}`).join(", ")
        : "memory has not been on"
    }.`,
  ];
  for (const { type, title, empty } of SECTIONS) {
    out.push("", `## ${title}`, "");
    const list = s.notes[type];
    out.push(list.length ? list.map(noteMarkdown).join("\n") : empty);
    if (s.omitted[type]) out.push("", `${s.omitted[type]} older ${MEMORY_ITEM_TYPE_INFO[type].plural.toLowerCase()} not listed.`);
  }

  const f = s.findings;
  out.push("", "## Open findings", "");
  out.push(
    f.open
      ? `${f.open} distinct open finding${f.open === 1 ? "" : "s"}: ${SEVERITIES.filter((sev) => f.bySeverity[sev])
          .map((sev) => `${f.bySeverity[sev]} ${sev}`)
          .join(", ")}.`
      : "None.",
  );
  if (f.areas.length) {
    out.push("", "| Area | Open | Highest |", "| --- | --- | --- |");
    for (const a of f.areas) out.push(`| \`${a.component.replace(/`/g, "")}\` | ${a.open} | ${a.highest} |`);
  }
  if (f.maintainerFalsePositives) {
    out.push("", `${f.maintainerFalsePositives} of them a maintainer marked as a false positive (still reported and counted).`);
  }
  out.push(
    "",
    `Fixed so far: ${f.fixedVerified} verified by a merged pull request, ${f.fixedByMaintainer} marked fixed by a maintainer. ${f.recurring} came back after a fix at least once.`,
  );

  out.push("", "## Needs a look", "");
  out.push(
    s.needsReview.length
      ? `Something these cite changed since they were confirmed:\n\n${s.needsReview.map(noteMarkdown).join("\n")}`
      : "Nothing.",
  );
  if (s.unreviewed) {
    out.push("", `${s.unreviewed} proposed observation${s.unreviewed === 1 ? "" : "s"} waiting for a maintainer (not listed).`);
  }
  return `${out.join("\n")}\n`;
}
