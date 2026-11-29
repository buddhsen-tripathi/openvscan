import type { AgentProvider } from "@openvscan/core";
import {
  type ChangedFile,
  claimNextExtraction,
  existingNotes,
  extractionContext,
  finishImport,
  type ImportStep,
  importPlan,
  importSteps,
  knownStatementKeys,
  markExtraction,
  outdatedTargets,
  saveExtraction,
  validateProposals,
} from "@openvscan/memory";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { agentFailure, agentInvocation, CODEX_HOME, CURSOR_CLI_CONFIG, CURSOR_CONFIG_PATH, DIFF_PATH, PROMPT_PATH, TASK_DIR, WORK_DIR } from "./agent";
import type { Box } from "./box";
import { markCredentialUsed, prepareAgentAccess } from "./credential";
import { getBranchHeadSha } from "@openvscan/github";
import { getDb, githubFor } from "./db";
import { buildMemoryPrompt, MEMORY_PATH, MEMORY_TASK, NOTES_PATH, parseMemoryProposal } from "./memory-agent";
import { agentBoxFor } from "./sandbox";
import { checkout } from "./workflow";

/**
 * Repository memory's background work, two kinds:
 * - extraction, one instance per attempt (`<extractionId>-<attempt>`),
 *   claimed from the repository's queue: load → ai:start (check out the
 *   default branch as it is now, write the diff, the existing notes and the
 *   prompt, egress = agent) → poll → ai:collect (lock egress, validate, store
 *   candidates) → cleanup → next (start the next queued one). Any error
 *   marks the extraction failed; a maintainer can retry it.
 * - import (`import-<repositoryId>-<revision>`): replay stored reviews
 *   when memory is turned on. No sandbox, no AI.
 */

export type MemoryParams =
  | { kind?: "extract"; extractionId: string }
  | { kind: "import"; repositoryId: string; revision: number };

/** Reviews and merges replayed per step. */
const IMPORT_CHUNK = 20;

const POLL_INTERVAL = "30 seconds";
const MAX_POLLS = 20; // ≈ 10 minutes

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 1000);

type Context = NonNullable<Awaited<ReturnType<typeof extractionContext>>>;

export class MemoryWorkflow extends WorkflowEntrypoint<Env, MemoryParams> {
  async run(event: Readonly<WorkflowEvent<MemoryParams>>, step: WorkflowStep) {
    const params = event.payload;
    if (params.kind === "import") return runImport(this.env, step, params.repositoryId, params.revision);
    const { extractionId } = params;
    const env = this.env;
    let repositoryId: string | null = null;
    let box: Box | null = null;

    try {
      const c = await step.do("load", async () => {
        const db = getDb(env);
        const x = await extractionContext(db, extractionId);
        // Claimed by `claimNextExtraction`, which marked it running.
        return x && x.status === "running" ? x : null;
      });
      if (!c) return { skipped: true };
      repositoryId = c.repositoryId;
      const sb = agentBoxFor(env, `memory-${c.id}-${c.attempt}`);
      box = sb;

      const started = await step.do("ai:start", { retries: { limit: 1, delay: "10 seconds" }, timeout: "15 minutes" }, async () =>
        startExtraction(env, sb, c),
      );
      if (!started.ok) throw new Error(started.error);

      let outcome: { state: string; exitCode?: number } = { state: "running" };
      for (let i = 0; i < MAX_POLLS && outcome.state === "running"; i++) {
        await step.sleep(`ai:wait:${i}`, POLL_INTERVAL);
        outcome = await step.do(`ai:poll:${i}`, async () => {
          const s = await sb.taskState(TASK_DIR);
          return s.state === "exited" ? { state: "exited", exitCode: s.exitCode } : { state: s.state };
        });
      }
      const result = await step.do("ai:collect", async () =>
        collectExtraction(env, sb, c, started.changedPaths, started.notes, outcome),
      );
      await step.do("cleanup", async () => {
        await sb.destroy();
        return true;
      });
      await step.do("next", async () => startNextExtraction(env, c.repositoryId));
      return result;
    } catch (err) {
      const message = errMsg(err);
      await step.do("fail", async () => {
        await markExtraction(getDb(env), extractionId, { status: "failed", error: message, completedAt: new Date() });
        if (box) {
          await box.lockEgress().catch(() => {});
          await box.destroy().catch(() => {});
        }
        return true;
      });
      if (repositoryId) {
        const repo = repositoryId;
        await step.do("next", async () => startNextExtraction(env, repo)).catch(() => {});
      }
      return { failed: true, error: message };
    }
  }
}

/**
 * Start the repository's next queued extraction, if none is running. The
 * instance id is the attempt's, so starting it twice is a no-op.
 */
export async function startNextExtraction(env: Env, repositoryId: string): Promise<string | null> {
  const db = getDb(env);
  const next = await claimNextExtraction(db, repositoryId);
  if (!next) return null;
  const id = `${next.id}-${next.attempt}`;
  try {
    await env.MEMORY_WORKFLOW.create({ id, params: { extractionId: next.id } });
  } catch (err) {
    if (/already exists/i.test(String(err))) return id;
    await markExtraction(db, next.id, { status: "failed", error: "Couldn't start the agent. Try again.", completedAt: new Date() });
    throw err;
  }
  return id;
}

/** Replay stored reviews into memory, in chunks of durable steps. */
async function runImport(env: Env, step: WorkflowStep, repositoryId: string, revision: number) {
  const plan = await step.do("import:plan", async () => importPlan(getDb(env), repositoryId));
  const loadChangedFiles = async (runId: string) => {
    const obj = await env.ARTIFACTS.get(`runs/${runId}/files.json`);
    return obj ? ((await obj.json()) as ChangedFile[]) : null;
  };
  let reviews = 0;
  let merges = 0;
  for (let i = 0; i * IMPORT_CHUNK < plan.steps.length; i++) {
    const chunk: ImportStep[] = plan.steps.slice(i * IMPORT_CHUNK, (i + 1) * IMPORT_CHUNK);
    const r = await step.do(`import:${i}`, { retries: { limit: 3, delay: "10 seconds" } }, async () =>
      importSteps(getDb(env), repositoryId, chunk, loadChangedFiles),
    );
    reviews += r.reviews;
    merges += r.merges;
    // Memory was turned off meanwhile: stop here.
    if (r.stopped) return { stopped: true, reviews, merges };
  }
  await step.do("import:finish", async () => {
    await finishImport(
      getDb(env),
      repositoryId,
      { from: plan.from, to: plan.to, reviews, merges, truncated: plan.truncated },
      String(revision),
    );
    return true;
  });
  return { reviews, merges };
}

async function startExtraction(
  env: Env,
  sb: Box,
  c: Context,
): Promise<
  { ok: true; changedPaths: string[]; notes: { ref: string; itemId: string }[] } | { ok: false; error: string }
> {
  const db = getDb(env);
  const diff = await (await env.ARTIFACTS.get(`runs/${c.runId}/pr.diff`))?.text();
  if (!diff) return { ok: false, error: `The diff of #${c.prNumber}'s review is no longer stored.` };
  const files = (await (await env.ARTIFACTS.get(`runs/${c.runId}/files.json`))?.json()) as ChangedFile[] | undefined;
  const changedPaths = files
    ? files.filter((f) => f.status !== "removed").map((f) => f.path)
    : Object.keys(((await (await env.ARTIFACTS.get(`runs/${c.runId}/diff.json`))?.json()) as Record<string, unknown>) ?? {});

  await sb.start();
  // The default branch as it is now, so the agent writes down only what is
  // still true, and can tell which existing notes later changes made wrong.
  const currentSha = await getBranchHeadSha(githubFor(env, c.installationId), c.owner, c.repo, c.defaultBranch);
  await checkout(env, sb, {
    installationId: c.installationId,
    owner: c.owner,
    repo: c.repo,
    fullName: c.fullName,
    headSha: currentSha,
    isPr: false,
    baseRef: null,
  });
  const notes = await existingNotes(db, c.repositoryId);

  const provider = c.agent as AgentProvider;
  const access = await prepareAgentAccess(env, db, sb, c.userId, provider);
  if (!access.ok) return { ok: false, error: access.error };

  await sb.writeText(DIFF_PATH, diff);
  await sb.writeText(
    NOTES_PATH,
    JSON.stringify(
      notes.map((n) => ({ id: n.ref, type: n.type, statement: n.statement })),
      null,
      1,
    ),
  );
  await sb.writeText(
    PROMPT_PATH,
    buildMemoryPrompt({
      repoFullName: c.fullName,
      prNumber: c.prNumber,
      prTitle: c.prTitle,
      headSha: c.headSha,
      changedFiles: changedPaths,
      defaultBranch: c.defaultBranch,
      currentSha,
      existingNotes: notes.length,
    }),
  );
  const inv = agentInvocation(provider, access.kind, c.agentModel, access.keyStandIn, MEMORY_TASK);
  if (provider === "codex") await sb.exec(["mkdir", "-p", CODEX_HOME]);
  if (provider === "cursor") await sb.writeText(CURSOR_CONFIG_PATH, CURSOR_CLI_CONFIG);
  // From here until ai:collect the sandbox reaches only the model API.
  await sb.setEgress(access.egress);
  await sb.startTask(TASK_DIR, inv.argv, { cwd: WORK_DIR, env: { ...inv.env, ...access.env } });
  await markCredentialUsed(db, access.credentialId);
  return { ok: true, changedPaths, notes: notes.map((n) => ({ ref: n.ref, itemId: n.itemId })) };
}

async function collectExtraction(
  env: Env,
  sb: Box,
  c: Context,
  changedPaths: string[],
  notes: { ref: string; itemId: string }[],
  outcome: { state: string; exitCode?: number },
): Promise<{ candidates: number; rejected: number; outdated: number }> {
  // Revoke model access first, whatever happened.
  await sb.lockEgress().catch(() => {});
  if (outcome.state === "running") {
    await sb.killTask(TASK_DIR).catch(() => {});
    throw new Error("The agent timed out after 10 minutes.");
  }
  if (outcome.state === "lost") throw new Error("The sandbox stopped before the agent finished.");
  const provider = c.agent as AgentProvider;
  const raw = await sb.readText(MEMORY_PATH, 256 * 1024);
  if (raw == null) {
    const stdout = (await sb.readText(`${TASK_DIR}/stdout.log`, 8 * 1024 * 1024).catch(() => null)) ?? "";
    const stderr = (await sb.readText(`${TASK_DIR}/stderr.log`, 1024 * 1024).catch(() => null)) ?? "";
    throw new Error(agentFailure(provider, outcome.exitCode ?? -1, stdout, stderr));
  }
  // The raw output isn't kept: only what passes validation is stored.
  const proposal = parseMemoryProposal(raw);
  const db = getDb(env);
  const { accepted, rejected } = validateProposals(proposal.observations, {
    changedPaths: new Set(changedPaths),
    knownKeys: new Set(await knownStatementKeys(db, c.repositoryId)),
  });
  // Only handles this extraction was given; anything else is ignored.
  const byRef = new Map(notes.map((n) => [n.ref, n.itemId]));
  const outdated = await outdatedTargets(
    db,
    c.repositoryId,
    proposal.outdated.map((ref) => byRef.get(ref)).filter((id): id is string => Boolean(id)),
  );
  await saveExtraction(db, {
    id: c.id,
    repositoryId: c.repositoryId,
    prNumber: c.prNumber,
    headSha: c.headSha,
    accepted,
    rejected,
    outdated,
  });
  return { candidates: accepted.length, rejected: rejected.length, outdated: outdated.length };
}
