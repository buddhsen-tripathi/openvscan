import type * as schema from "@openvscan/db";
import type { DrizzleD1Database } from "drizzle-orm/d1";

/** Either Worker's Drizzle client over the shared D1 database. */
export type MemoryDb = DrizzleD1Database<typeof schema>;

/** One statement of a D1 batch (a batch is one transaction). */
export type Statement = Parameters<MemoryDb["batch"]>[0][number];

/** Run statements as one batch; nothing to do for none. */
export async function runBatch(db: MemoryDb, statements: Statement[]): Promise<void> {
  if (statements.length) await db.batch(statements as [Statement, ...Statement[]]);
}
