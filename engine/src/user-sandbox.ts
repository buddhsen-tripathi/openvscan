import type { SandboxStatus } from "@openvscan/core";
import { eq } from "drizzle-orm";
import { DaytonaError, ensureSnapshot, userDaytonaSettings, userSandboxImage, userSnapshotName } from "./daytona";
import { getDb, schema } from "./db";
import { userDaytonaKey } from "./sandbox";

/**
 * Users who save their own Daytona key get the review image as a snapshot in
 * their organization, created from the public image in USER_SANDBOX_IMAGE.
 * The settings page calls this (through the `prepareSandbox` RPC) to start
 * and follow the pull, and a run waits on it before checkout.
 */
export async function prepareUserSandbox(
  env: Env,
  userId: string,
  opts: { retry?: boolean; rethrow?: boolean } = {},
): Promise<SandboxStatus> {
  let status: SandboxStatus;
  try {
    const apiKey = await userDaytonaKey(env, userId);
    const image = userSandboxImage(env);
    status = await ensureSnapshot(userDaytonaSettings(env, apiKey), image, userSnapshotName(image), opts.retry);
  } catch (err) {
    const rejected = err instanceof DaytonaError && (err.status === 401 || err.status === 403);
    // In a run, let the step's retries handle anything but a refused key.
    if (opts.rethrow && !rejected) throw err;
    status = { state: "failed", error: rejected ? keyRejected(err.status) : message(err), keyRejected: rejected };
  }
  await getDb(env)
    .update(schema.sandboxAccount)
    .set({
      snapshotState: status.state,
      snapshotError: status.error,
      ...(opts.rethrow ? { lastUsedAt: new Date() } : {}),
    })
    .where(eq(schema.sandboxAccount.userId, userId));
  return status;
}

function keyRejected(status: number): string {
  return status === 401
    ? "Daytona rejected this API key. Check that it's complete and hasn't expired or been revoked."
    : "This Daytona API key is missing a permission. Create one with write:snapshots, write:sandboxes and delete:sandboxes.";
}

function message(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}
