import {
  MEMORY_LIMITS,
  type MemoryConfidence,
  type MemoryEvidenceKind,
  type MemoryEvidenceRelation,
  type MemoryFindingAction,
  type MemoryItemAction,
  type MemoryItemStatus,
  type MemoryItemType,
  type MemoryProducer,
  normalizeSkillLine,
  normalizeSkillText,
  SEVERITIES,
} from "@openvscan/core";
import * as schema from "@openvscan/db";
import { chunk } from "@openvscan/db";
import { and, asc, desc, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { type MemoryDb, runBatch, type Statement } from "./db";
import {
  cleanRepoPath,
  looksLikeSecret,
  patternScope,
  patternStatement,
  recurringPatterns,
  remediationStatement,
} from "./logic";

/**
 * Observations (`memory_item`): what the engine established from its own
 * records, what maintainers wrote, and what an agent proposed. Text lives in
 * immutable versions; maintainers govern every item through `actOnItem`.
 */

const mi = schema.memoryItem;
const mv = schema.memoryVersion;
const me = schema.memoryEvidence;
const mf = schema.memoryFinding;

const DAY_MS = 86_400_000;

export class MemoryNotFoundError extends Error {
  constructor(what = "That memory entry") {
    super(`${what} no longer exists. Reload and try again.`);
    this.name = "MemoryNotFoundError";
  }
}

export class MemoryItemConflictError extends Error {
  constructor() {
    super("Someone changed this memory entry in the meantime. Reload and try again.");
    this.name = "MemoryItemConflictError";
  }
}

export class MemoryInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryInputError";
  }
}

/** When a verified item needs re-confirming: conventions and architecture notes only. */
export function verifiedExpiry(type: MemoryItemType, from: Date): Date | null {
  return type === "convention" || type === "architecture"
    ? new Date(from.getTime() + MEMORY_LIMITS.verifiedTtlDays * DAY_MS)
    : null;
}

export function candidateExpiry(from: Date): Date {
  return new Date(from.getTime() + MEMORY_LIMITS.candidateTtlDays * DAY_MS);
}

export interface EvidenceDraft {
  kind: MemoryEvidenceKind;
  relation?: MemoryEvidenceRelation;
  prNumber?: number | null;
  commitSha?: string | null;
  fingerprint?: string | null;
  path?: string | null;
  startLine?: number | null;
  endLine?: number | null;
  note?: string | null;
}

export interface ItemDraft {
  type: MemoryItemType;
  status: "candidate" | "verified";
  statement: string;
  rationale?: string | null;
  confidence: MemoryConfidence;
  producer: MemoryProducer;
  actorId?: string | null;
  scopePaths: string[];
  tags: string[];
  /** Set for anything the engine or an agent may produce twice. */
  dedupeKey: string | null;
  evidence: EvidenceDraft[];
  at: Date;
  /** Only for items without a dedupe key; otherwise derived from it. */
  id?: string;
}

async function sha256Hex(text: string, bytes = 16): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest).slice(0, bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * An item with a dedupe key has an id derived from it, so writing the same
 * draft twice (a retried step, a redelivered webhook) touches nothing: the
 * item, its first version and its evidence all hit their primary keys.
 */
export function itemIdFor(repositoryId: string, dedupeKey: string): Promise<string> {
  return sha256Hex(`${repositoryId}\u0000${dedupeKey}`);
}

function evidenceKey(e: EvidenceDraft): string {
  return [e.kind, e.relation ?? "supports", e.prNumber ?? "", e.commitSha ?? "", e.fingerprint ?? "", e.path ?? "", e.startLine ?? ""].join("|");
}

export async function evidenceStatements(db: MemoryDb, itemId: string, version: number, evidence: EvidenceDraft[]) {
  const rows = await Promise.all(
    evidence.slice(0, MEMORY_LIMITS.evidence * 2).map(async (e) => ({
      id: `${itemId}:${await sha256Hex(evidenceKey(e), 8)}`,
      itemId,
      version,
      kind: e.kind,
      relation: e.relation ?? "supports",
      prNumber: e.prNumber ?? null,
      commitSha: e.commitSha ?? null,
      fingerprint: e.fingerprint ?? null,
      path: e.path ?? null,
      startLine: e.startLine ?? null,
      endLine: e.endLine ?? null,
      note: e.note ? normalizeSkillLine(e.note, 300) : null,
    })),
  );
  return rows.map((r) => db.insert(me).values(r).onConflictDoNothing());
}

/** Statements that create an item with its first version and evidence. */
export async function itemStatements(db: MemoryDb, repositoryId: string, d: ItemDraft): Promise<Statement[]> {
  const id = d.dedupeKey ? await itemIdFor(repositoryId, d.dedupeKey) : (d.id ?? crypto.randomUUID());
  const verified = d.status === "verified";
  return [
    db
      .insert(mi)
      .values({
        id,
        repositoryId,
        type: d.type,
        status: d.status,
        currentVersion: 1,
        scopePaths: d.scopePaths.slice(0, MEMORY_LIMITS.scopePaths),
        tags: [...new Set(d.tags.filter(Boolean))].slice(0, 8),
        dedupeKey: d.dedupeKey,
        firstSeenAt: d.at,
        lastVerifiedAt: verified ? d.at : null,
        expiresAt: verified ? verifiedExpiry(d.type, d.at) : candidateExpiry(d.at),
      })
      .onConflictDoNothing(),
    db
      .insert(mv)
      .values({
        itemId: id,
        version: 1,
        statement: d.statement,
        rationale: d.rationale ?? null,
        confidence: d.confidence,
        producer: d.producer,
        actorId: d.actorId ?? null,
      })
      .onConflictDoNothing(),
    ...(await evidenceStatements(db, id, 1, d.evidence)),
  ];
}

function feedbackInsert(db: MemoryDb, values: Omit<typeof schema.memoryFeedback.$inferInsert, "id">) {
  return db.insert(schema.memoryFeedback).values({ id: crypto.randomUUID(), ...values });
}

/* ---------------------------- Engine knowledge --------------------------- */

const sevRank = (s: string) => SEVERITIES.indexOf(s as (typeof SEVERITIES)[number]);

/** One fix note per fixed finding (most severe first, capped), for a merged pull request. */
export async function remediationStatements(
  db: MemoryDb,
  repositoryId: string,
  fixed: { fingerprint: string; title: string; severity: string; filePath: string | null; ruleId: string | null; cwe: string | null }[],
  pr: { number: number; commitSha: string; at: Date },
): Promise<Statement[]> {
  const top = [...fixed].sort((a, b) => sevRank(a.severity) - sevRank(b.severity)).slice(0, MEMORY_LIMITS.remediationsPerMerge);
  const out: Statement[] = [];
  for (const f of top) {
    out.push(
      ...(await itemStatements(db, repositoryId, {
        type: "remediation",
        status: "verified",
        statement: remediationStatement(f, pr.number),
        confidence: "established",
        producer: "engine",
        scopePaths: f.filePath ? [f.filePath] : [],
        tags: [f.cwe ?? "", f.ruleId ?? ""],
        dedupeKey: `remediation:${f.fingerprint}:${pr.number}`,
        evidence: [
          { kind: "pull_request", prNumber: pr.number, commitSha: pr.commitSha },
          { kind: "finding", fingerprint: f.fingerprint, path: f.filePath },
        ],
        at: pr.at,
      })),
    );
  }
  return out;
}

/** Most history rows pattern detection reads, newest first. */
const PATTERN_SCAN_LIMIT = 5000;

/**
 * Re-derive recurring patterns from the finding history and store new ones.
 * An existing pattern the engine still owns gets a new version when more
 * pull requests join it; one a maintainer corrected, archived or rejected is
 * left alone.
 */
export async function recordPatterns(db: MemoryDb, repositoryId: string, at = new Date()): Promise<number> {
  const history = await db
    .select({
      fingerprint: mf.fingerprint,
      source: mf.source,
      ruleId: mf.ruleId,
      cwe: mf.cwe,
      title: mf.title,
      severity: mf.severity,
      filePath: mf.filePath,
      introducedPrNumber: mf.introducedPrNumber,
      aiVerdict: mf.aiVerdict,
      humanVerdict: mf.humanVerdict,
    })
    .from(mf)
    .where(and(eq(mf.repositoryId, repositoryId), isNotNull(mf.introducedPrNumber)))
    .orderBy(desc(mf.lastSeenAt))
    .limit(PATTERN_SCAN_LIMIT);
  const patterns = recurringPatterns(history);
  if (!patterns.length) return 0;

  const existing = new Map<string, { id: string; status: MemoryItemStatus; currentVersion: number }>();
  for (const keys of chunk(
    patterns.map((p) => p.dedupeKey),
    90,
  )) {
    const rows = await db
      .select({ id: mi.id, dedupeKey: mi.dedupeKey, status: mi.status, currentVersion: mi.currentVersion })
      .from(mi)
      .where(and(eq(mi.repositoryId, repositoryId), inArray(mi.dedupeKey, keys)));
    for (const r of rows) if (r.dedupeKey) existing.set(r.dedupeKey, r);
  }

  const statements: Statement[] = [];
  for (const p of patterns) {
    const evidence: EvidenceDraft[] = [
      ...p.prNumbers.slice(-6).map((n): EvidenceDraft => ({ kind: "pull_request", prNumber: n })),
      ...p.fingerprints.slice(0, 2).map((fp): EvidenceDraft => ({ kind: "finding", fingerprint: fp })),
    ];
    const statement = patternStatement(p);
    const have = existing.get(p.dedupeKey);
    if (!have) {
      statements.push(
        ...(await itemStatements(db, repositoryId, {
          type: "recurring_pattern",
          status: "verified",
          statement,
          confidence: "established",
          producer: "engine",
          scopePaths: patternScope(p.component),
          tags: [p.cwe ?? "", p.ruleId ?? ""],
          dedupeKey: p.dedupeKey,
          evidence,
          at,
        })),
      );
      continue;
    }
    if (have.status !== "verified" && have.status !== "stale") continue;
    const current = await db.query.memoryVersion.findFirst({
      where: and(eq(mv.itemId, have.id), eq(mv.version, have.currentVersion)),
      columns: { statement: true, producer: true },
    });
    if (!current || current.producer !== "engine" || current.statement === statement) continue;
    const next = have.currentVersion + 1;
    statements.push(
      db
        .insert(mv)
        .values({ itemId: have.id, version: next, statement, confidence: "established", producer: "engine" })
        .onConflictDoNothing(),
      db
        .update(mi)
        .set({ currentVersion: next, status: "verified", lastVerifiedAt: at, updatedAt: at })
        .where(and(eq(mi.id, have.id), eq(mi.currentVersion, have.currentVersion))),
      ...(await evidenceStatements(db, have.id, next, evidence)),
    );
  }
  await runBatch(db, statements);
  return patterns.length;
}

/**
 * Housekeeping, run with each recorded review: unreviewed candidates past
 * their time are deleted, and verified notes past theirs turn stale until a
 * maintainer re-confirms them.
 */
export function sweepStatements(db: MemoryDb, repositoryId: string, now: Date): Statement[] {
  return [
    db.delete(mi).where(and(eq(mi.repositoryId, repositoryId), eq(mi.status, "candidate"), lt(mi.expiresAt, now))),
    db
      .update(mi)
      .set({ status: "stale", updatedAt: now })
      .where(and(eq(mi.repositoryId, repositoryId), eq(mi.status, "verified"), lt(mi.expiresAt, now))),
  ];
}

/**
 * A merged pull request removed or renamed files that verified items cite:
 * those turn stale, with the change recorded as contradicting evidence.
 */
export async function staleStatements(
  db: MemoryDb,
  repositoryId: string,
  removed: ReadonlyMap<string, string>,
  pr: { number: number; commitSha: string; at: Date },
): Promise<{ statements: Statement[]; items: number }> {
  if (!removed.size) return { statements: [], items: 0 };
  const hits = new Map<string, { version: number; notes: Set<string> }>();
  for (const paths of chunk([...removed.keys()], 90)) {
    const rows = await db
      .select({ itemId: me.itemId, path: me.path, version: mi.currentVersion })
      .from(me)
      .innerJoin(mi, eq(mi.id, me.itemId))
      .where(and(eq(mi.repositoryId, repositoryId), eq(mi.status, "verified"), eq(me.relation, "supports"), inArray(me.path, paths)));
    for (const r of rows) {
      const hit = hits.get(r.itemId) ?? { version: r.version, notes: new Set<string>() };
      hit.notes.add(removed.get(r.path as string) as string);
      hits.set(r.itemId, hit);
    }
  }
  const statements: Statement[] = [];
  for (const [itemId, hit] of hits) {
    statements.push(
      db.update(mi).set({ status: "stale", updatedAt: pr.at }).where(and(eq(mi.id, itemId), eq(mi.status, "verified"))),
      ...(await evidenceStatements(
        db,
        itemId,
        hit.version,
        [...hit.notes].slice(0, 3).map((note) => ({
          kind: "pull_request" as const,
          relation: "contradicts" as const,
          prNumber: pr.number,
          commitSha: pr.commitSha,
          note,
        })),
      )),
    );
  }
  return { statements, items: hits.size };
}

/* --------------------------- Maintainer actions -------------------------- */

const TRANSITIONS: Record<Exclude<MemoryItemAction, "correct" | "delete">, { from: MemoryItemStatus[]; to: MemoryItemStatus }> = {
  confirm: { from: ["candidate"], to: "verified" },
  revalidate: { from: ["verified", "stale"], to: "verified" },
  reject: { from: ["candidate", "verified", "stale"], to: "rejected" },
  archive: { from: ["candidate", "verified", "stale"], to: "archived" },
  restore: { from: ["archived", "rejected"], to: "candidate" },
};

/** Which actions an item in `status` offers. */
export function itemActions(status: MemoryItemStatus): MemoryItemAction[] {
  const out = (Object.keys(TRANSITIONS) as (keyof typeof TRANSITIONS)[]).filter((a) => TRANSITIONS[a].from.includes(status));
  return [...out, ...(status === "candidate" || status === "verified" || status === "stale" ? (["correct"] as const) : []), "delete"];
}

export interface ItemText {
  statement: string;
  rationale?: string | null;
  scopePaths?: string[];
}

/** Clean a maintainer's text, or say what is wrong with it. */
export function cleanItemText(input: ItemText): { statement: string; rationale: string | null; scopePaths: string[] } {
  const statement = normalizeSkillLine(input.statement, MEMORY_LIMITS.statement + 1);
  if (statement.length < 3) throw new MemoryInputError("Write the observation as at least a few words.");
  if (statement.length > MEMORY_LIMITS.statement) {
    throw new MemoryInputError(`Keep the observation within ${MEMORY_LIMITS.statement} characters.`);
  }
  const rationale = input.rationale ? normalizeSkillText(input.rationale).trim().slice(0, MEMORY_LIMITS.rationale + 1) : "";
  if (rationale.length > MEMORY_LIMITS.rationale) {
    throw new MemoryInputError(`Keep the rationale within ${MEMORY_LIMITS.rationale} characters.`);
  }
  if (looksLikeSecret(`${statement}\n${rationale}`)) {
    throw new MemoryInputError("That looks like it contains a credential. Memory must not hold secrets.");
  }
  const scopePaths: string[] = [];
  for (const raw of input.scopePaths ?? []) {
    if (!raw.trim()) continue;
    const p = cleanRepoPath(raw);
    if (!p) throw new MemoryInputError(`"${raw.slice(0, 80)}" isn't a path or glob inside the repository.`);
    if (!scopePaths.includes(p)) scopePaths.push(p);
  }
  if (scopePaths.length > MEMORY_LIMITS.scopePaths) {
    throw new MemoryInputError(`At most ${MEMORY_LIMITS.scopePaths} paths per observation.`);
  }
  return { statement, rationale: rationale || null, scopePaths };
}

/** A maintainer writes an observation: verified from the start. */
export async function addObservation(
  db: MemoryDb,
  input: ItemText & { repositoryId: string; actorId: string; type: "convention" | "architecture" },
): Promise<{ id: string }> {
  const text = cleanItemText(input);
  const id = crypto.randomUUID();
  await runBatch(
    db,
    await itemStatements(db, input.repositoryId, {
      id,
      type: input.type,
      status: "verified",
      ...text,
      confidence: "established",
      producer: "maintainer",
      actorId: input.actorId,
      tags: [],
      dedupeKey: null,
      evidence: [],
      at: new Date(),
    }),
  );
  return { id };
}

/**
 * A maintainer acts on an observation. `expectedVersion` and
 * `expectedStatus` are what they saw: if either moved, nothing changes and
 * `MemoryItemConflictError` says to reload.
 */
export async function actOnItem(
  db: MemoryDb,
  input: {
    repositoryId: string;
    itemId: string;
    action: MemoryItemAction;
    actorId: string;
    expectedVersion: number;
    expectedStatus: MemoryItemStatus;
    reason?: string | null;
    correction?: ItemText;
  },
): Promise<{ status: MemoryItemStatus | "deleted"; version: number }> {
  const item = await db.query.memoryItem.findFirst({
    where: and(eq(mi.id, input.itemId), eq(mi.repositoryId, input.repositoryId)),
  });
  if (!item) throw new MemoryNotFoundError();
  if (item.currentVersion !== input.expectedVersion || item.status !== input.expectedStatus) {
    throw new MemoryItemConflictError();
  }
  if (!itemActions(item.status).includes(input.action)) {
    throw new MemoryInputError(`A ${item.status} entry can't be changed that way.`);
  }
  const now = new Date();
  const reason = input.reason ? normalizeSkillLine(input.reason, 500) || null : null;
  const same = and(eq(mi.id, item.id), eq(mi.currentVersion, item.currentVersion), eq(mi.status, item.status));
  const feedback = (version: number | null, keepReason = true) =>
    feedbackInsert(db, {
      repositoryId: input.repositoryId,
      targetType: "item",
      targetId: item.id,
      version,
      action: input.action,
      actorId: input.actorId,
      reason: keepReason ? reason : null,
    });

  if (input.action === "delete") {
    const gone = await db.delete(mi).where(same).returning({ id: mi.id });
    if (!gone.length) throw new MemoryItemConflictError();
    // The audit trail outlives the item, without its words.
    await feedback(item.currentVersion, false);
    return { status: "deleted", version: item.currentVersion };
  }

  if (input.action === "correct") {
    if (!input.correction) throw new MemoryInputError("Write the corrected observation.");
    const text = cleanItemText(input.correction);
    const next = item.currentVersion + 1;
    try {
      await db.batch([
        // A concurrent correction took this version number first: the batch fails whole.
        db.insert(mv).values({
          itemId: item.id,
          version: next,
          statement: text.statement,
          rationale: text.rationale,
          confidence: "established",
          producer: "maintainer",
          actorId: input.actorId,
        }),
        db
          .update(mi)
          .set({
            currentVersion: next,
            status: "verified",
            scopePaths: input.correction.scopePaths ? text.scopePaths : item.scopePaths,
            lastVerifiedAt: now,
            expiresAt: verifiedExpiry(item.type, now),
            updatedAt: now,
          })
          .where(same),
        feedback(next),
      ]);
    } catch (err) {
      if (/UNIQUE|PRIMARY KEY|constraint/i.test(String(err))) throw new MemoryItemConflictError();
      throw err;
    }
    const after = await db.query.memoryItem.findFirst({ where: eq(mi.id, item.id), columns: { currentVersion: true } });
    if (after?.currentVersion !== next) throw new MemoryItemConflictError();
    return { status: "verified", version: next };
  }

  const t = TRANSITIONS[input.action];
  const expiresAt =
    t.to === "verified" ? verifiedExpiry(item.type, now) : t.to === "candidate" ? candidateExpiry(now) : null;
  const changed = await db
    .update(mi)
    .set({
      status: t.to,
      expiresAt,
      ...(t.to === "verified" ? { lastVerifiedAt: now } : {}),
      updatedAt: now,
    })
    .where(same)
    .returning({ id: mi.id });
  if (!changed.length) throw new MemoryItemConflictError();
  await feedback(item.currentVersion);
  return { status: t.to, version: item.currentVersion };
}

/**
 * A maintainer's verdict on a finding in the history. Verdicts are context
 * for later triage, never a suppression: scanners still report the finding
 * and the gate still counts it.
 */
export async function actOnFinding(
  db: MemoryDb,
  input: { repositoryId: string; findingId: string; action: MemoryFindingAction; actorId: string; reason?: string | null },
): Promise<void> {
  const row = await db.query.memoryFinding.findFirst({
    where: and(eq(mf.id, input.findingId), eq(mf.repositoryId, input.repositoryId)),
    columns: { id: true, status: true },
  });
  if (!row) throw new MemoryNotFoundError("That finding");
  const now = new Date();
  let change: Partial<typeof mf.$inferInsert>;
  if (input.action === "accept_fix") {
    if (row.status !== "open") throw new MemoryInputError("Only an open finding can be marked as fixed.");
    change = { status: "resolved", resolution: "maintainer_confirmed", resolvedAt: now, resolvedPrNumber: null, resolvedCommitSha: null };
  } else if (input.action === "clear") {
    change = { humanVerdict: null, humanVerdictBy: null, humanVerdictAt: null };
  } else {
    change = {
      humanVerdict: input.action === "confirm" ? "confirmed" : "false_positive",
      humanVerdictBy: input.actorId,
      humanVerdictAt: now,
    };
  }
  await db.batch([
    db
      .update(mf)
      .set({ ...change, updatedAt: now })
      .where(input.action === "accept_fix" ? and(eq(mf.id, row.id), eq(mf.status, "open")) : eq(mf.id, row.id)),
    feedbackInsert(db, {
      repositoryId: input.repositoryId,
      targetType: "finding",
      targetId: row.id,
      action: input.action,
      actorId: input.actorId,
      reason: input.reason ? normalizeSkillLine(input.reason, 500) || null : null,
    }),
  ]);
}

/* -------------------------------- Reading -------------------------------- */

export interface MemoryItemView {
  id: string;
  type: MemoryItemType;
  status: MemoryItemStatus;
  version: number;
  statement: string;
  rationale: string | null;
  confidence: MemoryConfidence;
  producer: MemoryProducer;
  scopePaths: string[];
  tags: string[];
  firstSeenAt: Date;
  lastVerifiedAt: Date | null;
  expiresAt: Date | null;
  evidence: {
    kind: MemoryEvidenceKind;
    relation: MemoryEvidenceRelation;
    prNumber: number | null;
    commitSha: string | null;
    fingerprint: string | null;
    path: string | null;
    startLine: number | null;
    endLine: number | null;
    note: string | null;
  }[];
  actions: MemoryItemAction[];
}

/** Most items one listing returns. */
export const MEMORY_ITEMS_LIMIT = 2000;

export async function listMemoryItems(db: MemoryDb, repositoryId: string): Promise<MemoryItemView[]> {
  const rows = await db
    .select({
      id: mi.id,
      type: mi.type,
      status: mi.status,
      version: mi.currentVersion,
      scopePaths: mi.scopePaths,
      tags: mi.tags,
      firstSeenAt: mi.firstSeenAt,
      lastVerifiedAt: mi.lastVerifiedAt,
      expiresAt: mi.expiresAt,
      statement: mv.statement,
      rationale: mv.rationale,
      confidence: mv.confidence,
      producer: mv.producer,
    })
    .from(mi)
    .innerJoin(mv, and(eq(mv.itemId, mi.id), eq(mv.version, mi.currentVersion)))
    .where(eq(mi.repositoryId, repositoryId))
    .orderBy(desc(mi.updatedAt))
    .limit(MEMORY_ITEMS_LIMIT);
  const evidence = new Map<string, MemoryItemView["evidence"]>();
  for (const ids of chunk(
    rows.map((r) => r.id),
    90,
  )) {
    const ev = await db
      .select({
        itemId: me.itemId,
        kind: me.kind,
        relation: me.relation,
        prNumber: me.prNumber,
        commitSha: me.commitSha,
        fingerprint: me.fingerprint,
        path: me.path,
        startLine: me.startLine,
        endLine: me.endLine,
        note: me.note,
      })
      .from(me)
      .where(inArray(me.itemId, ids))
      .orderBy(asc(me.createdAt));
    for (const { itemId, ...e } of ev) {
      const list = evidence.get(itemId) ?? [];
      list.push(e);
      evidence.set(itemId, list);
    }
  }
  return rows.map((r) => ({ ...r, evidence: evidence.get(r.id) ?? [], actions: itemActions(r.status) }));
}

/** Most history rows one listing returns. */
export const MEMORY_FINDINGS_LIMIT = 1000;

export async function listMemoryFindings(db: MemoryDb, repositoryId: string) {
  return db
    .select({
      id: mf.id,
      source: mf.source,
      ruleId: mf.ruleId,
      cwe: mf.cwe,
      title: mf.title,
      severity: mf.severity,
      filePath: mf.filePath,
      status: mf.status,
      aiVerdict: mf.aiVerdict,
      humanVerdict: mf.humanVerdict,
      introducedPrNumber: mf.introducedPrNumber,
      prNumbers: mf.prNumbers,
      runCount: mf.runCount,
      recurrences: mf.recurrences,
      resolution: mf.resolution,
      resolvedPrNumber: mf.resolvedPrNumber,
      firstSeenAt: mf.firstSeenAt,
      lastSeenAt: mf.lastSeenAt,
    })
    .from(mf)
    .where(eq(mf.repositoryId, repositoryId))
    .orderBy(sql`${mf.status} = 'resolved'`, desc(mf.lastSeenAt))
    .limit(MEMORY_FINDINGS_LIMIT);
}
