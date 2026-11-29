import {
  AGENT_INFO,
  type AgentProvider,
  MEMORY_FINDING_ACTIONS,
  MEMORY_ITEM_ACTIONS,
  MEMORY_ITEM_STATUSES,
  MEMORY_LIMITS,
  type MemoryFindingAction,
  type MemoryItemAction,
  type MemoryItemStatus,
} from "@openvscan/core";
import {
  actOnFinding,
  actOnItem,
  addObservation,
  buildRewind,
  buildSnapshot,
  deleteMemory,
  extractablePullRequests,
  isMemoryEnabled,
  listMemoryFindings,
  listMemoryItems,
  MemoryConflictError,
  MemoryExtractionError,
  MemoryInputError,
  MemoryItemConflictError,
  MemoryNotFoundError,
  MemoryRangeError,
  memoryStatus,
  queueLearnBacklog,
  requestExtraction,
  rewindMarkdown,
  setAutoLearn,
  setMemoryEnabled,
  snapshotMarkdown,
} from "@openvscan/memory";
import { createServerFn } from "@tanstack/react-start";
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "@/lib/db";
import { getEngine } from "@/lib/engine";
import { requireUserId } from "@/lib/user";

/**
 * Repository memory in the dashboard. Only the repository's owner (the
 * OpenVScan user who connected it) can read or change its memory.
 */

async function ownedRepository(repositoryId: string) {
  const userId = await requireUserId();
  const repo = await getDb().query.repository.findFirst({
    where: and(
      eq(schema.repository.id, repositoryId),
      eq(schema.repository.userId, userId),
    ),
    columns: { id: true, agent: true, agentModel: true },
  });
  if (!repo) throw new Error("Repository not found");
  return { ...repo, userId };
}

const ownedRepositoryId = async (repositoryId: string) =>
  (await ownedRepository(repositoryId)).id;

const repoId = (data: unknown) => {
  if (typeof data !== "string" || !data) throw new Error("Missing repository");
  return data;
};

const KNOWN_ERRORS = [
  MemoryConflictError,
  MemoryItemConflictError,
  MemoryNotFoundError,
  MemoryInputError,
  MemoryExtractionError,
  MemoryRangeError,
];

/** Known failures cross the server-function boundary as plain messages. */
async function plain<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (KNOWN_ERRORS.some((E) => err instanceof E)) {
      throw new Error((err as Error).message);
    }
    throw err;
  }
}

const text = (v: unknown, max: number): string | undefined =>
  typeof v === "string" ? v.slice(0, max) : undefined;

const paths = (v: unknown): string[] | undefined =>
  Array.isArray(v)
    ? v
        .filter((p): p is string => typeof p === "string")
        .slice(0, 20)
        .map((p) => p.slice(0, 300))
    : undefined;

/* --------------------------------- Status -------------------------------- */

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
    const repo = await ownedRepository(data.repositoryId);
    const result = await plain(() =>
      setMemoryEnabled(getDb(), {
        repositoryId: repo.id,
        enabled: data.enabled,
        actorId: repo.userId,
        expectedRevision: data.revision,
      }),
    );
    // Turned on: replay the stored reviews in the background.
    if (result.enabled && result.revision !== data.revision) {
      await getEngine()
        .importMemory(repo.id, result.revision)
        .catch((err) =>
          console.error("memory: starting the import failed", err),
        );
    }
    return result;
  });

export const clearMemory = createServerFn({ method: "POST" })
  .validator(repoId)
  .handler(async ({ data }) => {
    const repo = await ownedRepository(data);
    await deleteMemory(getDb(), repo.id, repo.userId);
    return { message: "Memory deleted" };
  });

/* ------------------------------ Observations ----------------------------- */

export const getMemoryItems = createServerFn({ method: "GET" })
  .validator(repoId)
  .handler(async ({ data }) =>
    listMemoryItems(getDb(), await ownedRepositoryId(data)),
  );

export const actOnMemoryItem = createServerFn({ method: "POST" })
  .validator(
    (d: {
      repositoryId: string;
      itemId: string;
      action: MemoryItemAction;
      expectedVersion: number;
      expectedStatus: MemoryItemStatus;
      reason?: string;
      correction?: {
        statement: string;
        rationale?: string;
        scopePaths?: string[];
      };
    }) => {
      if (
        typeof d?.itemId !== "string" ||
        !MEMORY_ITEM_ACTIONS.includes(d.action) ||
        !MEMORY_ITEM_STATUSES.includes(d.expectedStatus) ||
        !Number.isInteger(d.expectedVersion)
      ) {
        throw new Error("Invalid request");
      }
      return {
        repositoryId: repoId(d.repositoryId),
        itemId: d.itemId,
        action: d.action,
        expectedVersion: d.expectedVersion,
        expectedStatus: d.expectedStatus,
        reason: text(d.reason, 500),
        correction:
          d.correction && typeof d.correction.statement === "string"
            ? {
                statement: d.correction.statement.slice(0, 2000),
                rationale: text(d.correction.rationale, 4000),
                scopePaths: paths(d.correction.scopePaths),
              }
            : undefined,
      };
    },
  )
  .handler(async ({ data }) => {
    const repo = await ownedRepository(data.repositoryId);
    return plain(() =>
      actOnItem(getDb(), {
        ...data,
        repositoryId: repo.id,
        actorId: repo.userId,
      }),
    );
  });

export const addMemoryObservation = createServerFn({ method: "POST" })
  .validator(
    (d: {
      repositoryId: string;
      type: "convention" | "architecture";
      statement: string;
      rationale?: string;
      scopePaths?: string[];
    }) => {
      if (
        (d?.type !== "convention" && d?.type !== "architecture") ||
        typeof d.statement !== "string"
      ) {
        throw new Error("Invalid request");
      }
      return {
        repositoryId: repoId(d.repositoryId),
        type: d.type,
        statement: d.statement.slice(0, 2000),
        rationale: text(d.rationale, 4000),
        scopePaths: paths(d.scopePaths),
      };
    },
  )
  .handler(async ({ data }) => {
    const repo = await ownedRepository(data.repositoryId);
    return plain(() =>
      addObservation(getDb(), {
        ...data,
        repositoryId: repo.id,
        actorId: repo.userId,
      }),
    );
  });

/* -------------------------------- Findings ------------------------------- */

export const getMemoryFindings = createServerFn({ method: "GET" })
  .validator(repoId)
  .handler(async ({ data }) =>
    listMemoryFindings(getDb(), await ownedRepositoryId(data)),
  );

export const actOnMemoryFinding = createServerFn({ method: "POST" })
  .validator(
    (d: {
      repositoryId: string;
      findingId: string;
      action: MemoryFindingAction;
      reason?: string;
    }) => {
      if (
        typeof d?.findingId !== "string" ||
        !MEMORY_FINDING_ACTIONS.includes(d.action)
      ) {
        throw new Error("Invalid request");
      }
      return {
        repositoryId: repoId(d.repositoryId),
        findingId: d.findingId,
        action: d.action,
        reason: text(d.reason, 500),
      };
    },
  )
  .handler(async ({ data }) => {
    const repo = await ownedRepository(data.repositoryId);
    await plain(() =>
      actOnFinding(getDb(), {
        ...data,
        repositoryId: repo.id,
        actorId: repo.userId,
      }),
    );
    return { ok: true };
  });

/* ------------------------------- Extraction ------------------------------ */

/** Merged pull requests to learn from, and whether this repository's agent can do it. */
export const getMemorySources = createServerFn({ method: "GET" })
  .validator(repoId)
  .handler(async ({ data }) => {
    const repo = await ownedRepository(data);
    const db = getDb();
    const credential = repo.agent
      ? await db.query.agentCredential.findFirst({
          where: and(
            eq(schema.agentCredential.userId, repo.userId),
            eq(schema.agentCredential.provider, repo.agent),
          ),
          columns: { id: true },
        })
      : null;
    return {
      agent: repo.agent,
      agentLabel: repo.agent ? AGENT_INFO[repo.agent].label : null,
      hasCredential: Boolean(credential),
      pullRequests: await extractablePullRequests(db, repo.id),
    };
  });

/** The repository's agent, when it can run: chosen in its settings, with a credential saved. */
async function usableAgent(repo: Awaited<ReturnType<typeof ownedRepository>>) {
  if (!repo.agent) {
    throw new Error(
      "Choose an AI agent for this repository in its settings first.",
    );
  }
  const agent: AgentProvider = repo.agent;
  const credential = await getDb().query.agentCredential.findFirst({
    where: and(
      eq(schema.agentCredential.userId, repo.userId),
      eq(schema.agentCredential.provider, agent),
    ),
    columns: { id: true },
  });
  if (!credential) {
    throw new Error(
      `Add a ${AGENT_INFO[agent].label} credential in Settings → AI agents first.`,
    );
  }
  return agent;
}

/** Start the queue; a failure leaves the work queued for the next start. */
async function runQueue(repositoryId: string) {
  try {
    await getEngine().runMemoryQueue(repositoryId);
  } catch (err) {
    console.error("memory: starting the extraction queue failed", err);
    throw new Error("Queued, but the agent couldn't be started. Try again.");
  }
}

export const learnFromPullRequest = createServerFn({ method: "POST" })
  .validator((d: { repositoryId: string; pullRequestId: string }) => {
    if (typeof d?.pullRequestId !== "string" || !d.pullRequestId) {
      throw new Error("Invalid request");
    }
    return {
      repositoryId: repoId(d.repositoryId),
      pullRequestId: d.pullRequestId,
    };
  })
  .handler(async ({ data }) => {
    const repo = await ownedRepository(data.repositoryId);
    const agent = await usableAgent(repo);
    const { id } = await plain(() =>
      requestExtraction(getDb(), {
        repositoryId: repo.id,
        pullRequestId: data.pullRequestId,
        actorId: repo.userId,
        agent,
        agentModel: repo.agentModel,
      }),
    );
    await runQueue(repo.id);
    return { id };
  });

/** Queue the most recent merged pull requests not learned from yet. */
export const learnBacklog = createServerFn({ method: "POST" })
  .validator((d: { repositoryId: string; limit: number }) => {
    if (!Number.isInteger(d?.limit) || d.limit < 1) {
      throw new Error("Invalid request");
    }
    return {
      repositoryId: repoId(d.repositoryId),
      limit: Math.min(d.limit, MEMORY_LIMITS.learnBatch),
    };
  })
  .handler(async ({ data }) => {
    const repo = await ownedRepository(data.repositoryId);
    const agent = await usableAgent(repo);
    const db = getDb();
    if (!(await isMemoryEnabled(db, repo.id))) {
      throw new Error("Turn repository memory on first.");
    }
    const queued = await queueLearnBacklog(db, {
      repositoryId: repo.id,
      actorId: repo.userId,
      agent,
      agentModel: repo.agentModel,
      limit: data.limit,
    });
    if (queued) await runQueue(repo.id);
    return { queued };
  });

export const setMemoryAutoLearn = createServerFn({ method: "POST" })
  .validator(
    (d: { repositoryId: string; autoLearn: boolean; revision: number }) => {
      if (typeof d?.autoLearn !== "boolean" || !Number.isInteger(d.revision)) {
        throw new Error("Invalid request");
      }
      return { ...d, repositoryId: repoId(d.repositoryId) };
    },
  )
  .handler(async ({ data }) => {
    const repo = await ownedRepository(data.repositoryId);
    if (data.autoLearn) await usableAgent(repo);
    return plain(() =>
      setAutoLearn(getDb(), {
        repositoryId: repo.id,
        autoLearn: data.autoLearn,
        expectedRevision: data.revision,
      }),
    );
  });

/* --------------------------- Snapshot and rewind -------------------------- */

/** An ISO date string, checked; converted to a Date in the handler. */
const isoDate = (v: unknown): string | undefined => {
  if (typeof v !== "string" || !v) return undefined;
  if (Number.isNaN(new Date(v).getTime())) throw new Error("Invalid date");
  return v;
};

/** What memory holds now, or as of a past date, with a Markdown export. */
export const getMemorySnapshot = createServerFn({ method: "GET" })
  .validator((d: { repositoryId: string; asOf?: string }) => ({
    repositoryId: repoId(d?.repositoryId),
    asOf: isoDate(d?.asOf),
  }))
  .handler(async ({ data }) => {
    const snapshot = await buildSnapshot(
      getDb(),
      await ownedRepositoryId(data.repositoryId),
      { asOf: data.asOf ? new Date(data.asOf) : undefined },
    );
    return { snapshot, markdown: snapshotMarkdown(snapshot) };
  });

/** What reviews saw between two dates, counted from memory's records. */
export const getMemoryRewind = createServerFn({ method: "GET" })
  .validator((d: { repositoryId: string; from: string; to: string }) => {
    const from = isoDate(d?.from);
    const to = isoDate(d?.to);
    if (!from || !to) throw new Error("Pick a date range");
    return { repositoryId: repoId(d.repositoryId), from, to };
  })
  .handler(async ({ data }) => {
    const repositoryId = await ownedRepositoryId(data.repositoryId);
    const rewind = await plain(() =>
      buildRewind(getDb(), repositoryId, {
        from: new Date(data.from),
        to: new Date(data.to),
      }),
    );
    return { rewind, markdown: rewindMarkdown(rewind) };
  });
