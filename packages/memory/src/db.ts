import type * as schema from "@openvscan/db";
import type { DrizzleD1Database } from "drizzle-orm/d1";

/** Either Worker's Drizzle client over the shared D1 database. */
export type MemoryDb = DrizzleD1Database<typeof schema>;
