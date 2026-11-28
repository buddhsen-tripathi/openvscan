import {
  deleteMemory,
  MemoryConflictError,
  memoryStatus,
  setMemoryEnabled,
} from "@openvscan/memory";
import { createServerFn } from "@tanstack/react-start";
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "@/lib/db";
import { requireUserId } from "@/lib/user";

/**
 * Repository memory in the dashboard. Only the repository's owner (the
 * OpenVScan user who connected it) can read or change its memory.
 */

async function ownedRepositoryId(repositoryId: string): Promise<string> {
  const userId = await requireUserId();
  const repo = await getDb().query.repository.findFirst({
    where: and(
      eq(schema.repository.id, repositoryId),
      eq(schema.repository.userId, userId),
    ),
    columns: { id: true },
  });
  if (!repo) throw new Error("Repository not found");
  return repo.id;
}

const repoId = (data: unknown) => {
  if (typeof data !== "string" || !data) throw new Error("Missing repository");
  return data;
};

export const getMemory = createServerFn({ method: "GET" })
  .validator(repoId)
  .handler(async ({ data }) =>
    memoryStatus(getDb(), await ownedRepositoryId(data)),
  );

export const setMemory = createServerFn({ method: "POST" })
  .validator(
    (d: { repositoryId: string; enabled: boolean; revision: number }) => {
      if (typeof d?.enabled !== "boolean" || !Number.isInteger(d.revision)) {
        throw new Error("Invalid request");
      }
      return { ...d, repositoryId: repoId(d.repositoryId) };
    },
  )
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const repositoryId = await ownedRepositoryId(data.repositoryId);
    try {
      return await setMemoryEnabled(getDb(), {
        repositoryId,
        enabled: data.enabled,
        actorId: userId,
        expectedRevision: data.revision,
      });
    } catch (err) {
      // Plain message across the server-function boundary.
      if (err instanceof MemoryConflictError) throw new Error(err.message);
      throw err;
    }
  });

export const clearMemory = createServerFn({ method: "POST" })
  .validator(repoId)
  .handler(async ({ data }) => {
    await deleteMemory(getDb(), await ownedRepositoryId(data));
    return { message: "Memory deleted" };
  });
