import { type SandboxStatus, sealSecret, secretHint } from "@openvscan/core";
import { createServerFn } from "@tanstack/react-start";
import { eq } from "drizzle-orm";
import { getDb, schema } from "@/lib/db";
import { getEngine } from "@/lib/engine";
import { limitReached, reviewAllowance, weeklyLimit } from "@/lib/quota";
import { requireUserId } from "@/lib/user";
import { getEnv } from "@/src/lib/env";

/**
 * Your own Daytona key: reviews of your repositories then run their checkout
 * and scanners in your Daytona organization, without the hosted service's
 * weekly limit. The engine copies the review image into the organization as a
 * snapshot (`prepareSandbox`), which takes a few minutes the first time.
 */

const ACCOUNT_COLUMNS = {
  id: true,
  hint: true,
  snapshotState: true,
  snapshotError: true,
  lastUsedAt: true,
  createdAt: true,
} as const;

/** Asks the engine to start or follow the snapshot. Never throws. */
async function prepare(userId: string, retry = false): Promise<SandboxStatus> {
  try {
    return await getEngine().prepareSandbox(userId, retry);
  } catch (err) {
    const error =
      err instanceof Error ? err.message : "The review engine is unreachable";
    await getDb()
      .update(schema.sandboxAccount)
      .set({ snapshotState: "failed", snapshotError: error.slice(0, 500) })
      .where(eq(schema.sandboxAccount.userId, userId));
    return { state: "failed", error, keyRejected: false };
  }
}

export const getSandboxSettings = createServerFn({ method: "GET" }).handler(
  async () => {
    const userId = await requireUserId();
    const db = getDb();
    let account = await db.query.sandboxAccount.findFirst({
      where: eq(schema.sandboxAccount.userId, userId),
      columns: ACCOUNT_COLUMNS,
    });
    // The page polls while the snapshot is being built; each poll moves it on.
    if (account?.snapshotState === "preparing") {
      await prepare(userId);
      account = await db.query.sandboxAccount.findFirst({
        where: eq(schema.sandboxAccount.userId, userId),
        columns: ACCOUNT_COLUMNS,
      });
    }
    const allowance = await reviewAllowance(userId);
    return {
      // Only the hosted service has a limit to lift; keep showing a saved key.
      available: weeklyLimit() !== null || Boolean(account),
      encryptionConfigured: Boolean(getEnv("CREDENTIALS_KEY")),
      allowance: { ...allowance, limitReached: limitReached(allowance) },
      account: account ?? null,
    };
  },
);

export const saveDaytonaKey = createServerFn({ method: "POST" })
  .validator((data: { apiKey: string }) => {
    const apiKey = typeof data?.apiKey === "string" ? data.apiKey.trim() : "";
    if (apiKey.length < 20 || apiKey.length > 4000) {
      throw new Error(
        "That doesn't look like a Daytona API key (expected 20–4000 characters)",
      );
    }
    if (/\s/.test(apiKey)) {
      throw new Error("The key must not contain spaces or line breaks");
    }
    return { apiKey };
  })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const key = getEnv("CREDENTIALS_KEY");
    if (!key) {
      throw new Error(
        "CREDENTIALS_KEY is not configured on this deployment — an operator must set it before keys can be saved",
      );
    }
    const db = getDb();
    const previous = await db.query.sandboxAccount.findFirst({
      where: eq(schema.sandboxAccount.userId, userId),
    });
    const id = previous?.id ?? crypto.randomUUID();
    // The row id is bound as AAD so a ciphertext can't be moved between rows.
    const sealed = await sealSecret(key, data.apiKey, id);
    const values = {
      provider: "daytona" as const,
      ciphertext: sealed.ciphertext,
      iv: sealed.iv,
      hint: secretHint(data.apiKey),
      snapshotState: "preparing" as const,
      snapshotError: null,
      lastUsedAt: null,
    };
    if (previous) {
      await db
        .update(schema.sandboxAccount)
        .set(values)
        .where(eq(schema.sandboxAccount.id, id));
    } else {
      await db.insert(schema.sandboxAccount).values({ id, userId, ...values });
    }

    const status = await prepare(userId);
    if (status.keyRejected) {
      // Don't keep a key Daytona refuses; put back the one it replaced.
      if (previous) {
        await db
          .update(schema.sandboxAccount)
          .set(previous)
          .where(eq(schema.sandboxAccount.id, id));
      } else {
        await db
          .delete(schema.sandboxAccount)
          .where(eq(schema.sandboxAccount.id, id));
      }
      throw new Error(status.error ?? "Daytona rejected this API key");
    }
    return status;
  });

/** "Try again" after the snapshot failed: deletes it in Daytona and rebuilds. */
export const retrySandbox = createServerFn({ method: "POST" }).handler(
  async () => {
    const userId = await requireUserId();
    const account = await getDb().query.sandboxAccount.findFirst({
      where: eq(schema.sandboxAccount.userId, userId),
      columns: { id: true },
    });
    if (!account) throw new Error("No Daytona key saved");
    return prepare(userId, true);
  },
);

export const deleteDaytonaKey = createServerFn({ method: "POST" }).handler(
  async () => {
    const userId = await requireUserId();
    await getDb()
      .delete(schema.sandboxAccount)
      .where(eq(schema.sandboxAccount.userId, userId));
    return { message: "Daytona key removed" };
  },
);
