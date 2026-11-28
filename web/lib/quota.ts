import { and, asc, eq, gte, isNull } from "drizzle-orm";
import { getDb, schema } from "@/lib/db";
import { getEnv } from "@/src/lib/env";

/**
 * The hosted service's weekly review limit. It keeps the cost of the
 * deployment's own sandboxes in check: each account gets FREE_REVIEWS_PER_WEEK
 * reviews per rolling 7 days, counted over the repositories it owns. Reviews
 * that run in the owner's own Daytona account don't count, and a deployment
 * without the setting (any self-hosted one, by default) has no limit.
 */

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export interface ReviewAllowance {
  /** Reviews per 7 days, or null for no limit. */
  limit: number | null;
  /** Reviews on this deployment's sandboxes in the last 7 days. */
  used: number;
  /** When the next review frees up, if the limit is reached. */
  nextAt: Date | null;
  /** Reviews run in the owner's own Daytona account, without a limit. */
  ownSandbox: boolean;
}

export function weeklyLimit(): number | null {
  const n = Number.parseInt(getEnv("FREE_REVIEWS_PER_WEEK") ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Where the next review of this user's repositories would run, and whether it may. */
export async function reviewAllowance(
  userId: string,
): Promise<ReviewAllowance> {
  const db = getDb();
  const account = await db.query.sandboxAccount.findFirst({
    where: eq(schema.sandboxAccount.userId, userId),
    columns: { snapshotState: true },
  });
  // A key whose image failed falls back to the hosted sandboxes until it's fixed.
  const ownSandbox = Boolean(account && account.snapshotState !== "failed");
  const limit = weeklyLimit();
  if (limit === null) return { limit, used: 0, nextAt: null, ownSandbox };

  const since = new Date(Date.now() - WEEK_MS);
  const rows = await db
    .select({ createdAt: schema.run.createdAt })
    .from(schema.run)
    .innerJoin(
      schema.repository,
      eq(schema.run.repositoryId, schema.repository.id),
    )
    .where(
      and(
        eq(schema.repository.userId, userId),
        isNull(schema.run.sandbox),
        gte(schema.run.createdAt, since),
      ),
    )
    .orderBy(asc(schema.run.createdAt))
    .limit(limit + 50);
  const used = rows.length;
  // The limit frees up when enough of the oldest counted reviews age out.
  const freeing = used >= limit ? rows[used - limit] : undefined;
  return {
    limit,
    used,
    nextAt: freeing ? new Date(freeing.createdAt.getTime() + WEEK_MS) : null,
    ownSandbox,
  };
}

export function limitReached(a: ReviewAllowance): boolean {
  return !a.ownSandbox && a.limit !== null && a.used >= a.limit;
}

/** Plain-text explanation, for GitHub and the dashboard. */
export function limitMessage(a: ReviewAllowance): string {
  const when = a.nextAt
    ? ` The next one frees up on ${a.nextAt.toUTCString().replace(/:\d\d GMT$/, " UTC")}.`
    : "";
  return `This account has used its ${a.limit} free reviews for the last 7 days on the hosted service.${when} For unlimited reviews, add your own Daytona API key in Settings, or self-host OpenVScan on your own Cloudflare account.`;
}

export class ReviewLimitError extends Error {
  constructor(readonly allowance: ReviewAllowance) {
    super(limitMessage(allowance));
    this.name = "ReviewLimitError";
  }
}
