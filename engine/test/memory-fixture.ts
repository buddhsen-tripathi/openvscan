import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as schema from "@openvscan/db";
import type { MemoryDb } from "@openvscan/memory";
import { drizzle } from "drizzle-orm/d1";
import { getPlatformProxy } from "wrangler";

/**
 * A real (local, in-memory) D1 with every migration applied, for testing
 * repository memory: its upserts lean on SQLite specifics (`excluded.*`,
 * JSON functions, conditional DO UPDATE) that only a database can check.
 */

const MIGRATIONS = join(__dirname, "../../packages/db/migrations");

export async function memoryTestDb() {
  const dir = mkdtempSync(join(tmpdir(), "ovs-memory-"));
  const config = join(dir, "wrangler.jsonc");
  writeFileSync(
    config,
    JSON.stringify({
      name: "memory-test",
      compatibility_date: "2026-11-01",
      d1_databases: [{ binding: "DB", database_name: "test", database_id: "test" }],
    }),
  );
  const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath: config, persist: false });
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    const sql = readFileSync(join(MIGRATIONS, file), "utf8");
    for (const stmt of sql.split("--> statement-breakpoint")) {
      if (stmt.trim()) await proxy.env.DB.prepare(stmt).run();
    }
  }
  const db = drizzle(proxy.env.DB, { schema }) as unknown as MemoryDb;

  await db.insert(schema.user).values({ id: "u1", email: "u1@example.test", name: "U" });
  await db.insert(schema.githubInstallation).values({
    id: "i1",
    userId: "u1",
    installationId: "1",
    accountLogin: "acme",
    accountType: "Organization",
  });
  await db.insert(schema.repository).values({
    id: "r1",
    userId: "u1",
    installationId: "i1",
    githubRepoId: "100",
    owner: "acme",
    name: "app",
    fullName: "acme/app",
  });

  let clock = Date.UTC(2026, 10, 1) / 1000;
  const tick = () => new Date((clock += 60) * 1000);

  const addPr = (id: string, number: number, headSha: string, state: "open" | "merged" = "open") =>
    db.insert(schema.pullRequest).values({
      id,
      repositoryId: "r1",
      number,
      title: `PR ${number}`,
      author: "dev",
      url: `https://github.com/acme/app/pull/${number}`,
      state,
      headRef: `b${number}`,
      headSha,
      baseRef: "main",
      baseSha: "base",
      headRepoFullName: "acme/app",
    });

  async function addRun(
    id: string,
    opts: { headSha: string; pr?: string | null; findings: Partial<typeof schema.finding.$inferInsert>[] },
  ) {
    const at = tick();
    await db.insert(schema.run).values({
      id,
      repositoryId: "r1",
      pullRequestId: opts.pr === undefined ? "pr1" : opts.pr,
      trigger: "pull_request",
      status: "completed",
      phase: "done",
      conclusion: "pass",
      headRef: "fix",
      headSha: opts.headSha,
      scanners: ["opengrep", "gitleaks"],
      failOn: "high",
      scannerStats: { opengrep: { status: "ok", findings: 1 }, gitleaks: { status: "ok", findings: 0 } },
      createdAt: at,
      completedAt: at,
    });
    for (const [i, f] of opts.findings.entries()) {
      await db.insert(schema.finding).values({
        id: `${id}-f${i}`,
        runId: id,
        source: "opengrep",
        title: "SQL injection",
        description: "d",
        severity: "high",
        filePath: "src/orders.ts",
        fingerprint: "fp-sqli",
        ...f,
      });
    }
  }

  return { proxy, db, tick, addPr, addRun };
}
