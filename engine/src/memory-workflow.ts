import type { AgentProvider } from "@openvscan/core";
import {
  type ChangedFile,
  extractionContext,
  knownStatementKeys,
  markExtraction,
  saveExtraction,
  validateProposals,
} from "@openvscan/memory";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { agentFailure, agentInvocation, CODEX_HOME, CURSOR_CLI_CONFIG, CURSOR_CONFIG_PATH, DIFF_PATH, PROMPT_PATH, TASK_DIR, WORK_DIR } from "./agent";
import type { Box } from "./box";
import { markCredentialUsed, prepareAgentAccess } from "./credential";
import { getDb } from "./db";
import { buildMemoryPrompt, MEMORY_PATH, MEMORY_TASK, parseMemoryProposal } from "./memory-agent";
import { agentBoxFor } from "./sandbox";

/**
 * Memory extraction, one instance per attempt (`<extractionId>-<attempt>`):
 * load → ai:start (diff + prompt, egress = agent) → poll → ai:collect (lock
 * egress, validate, store candidates) → cleanup. Any error marks the
 * extraction failed; a maintainer can retry it.
 */

export interface MemoryParams {
  extractionId: string;
}

const POLL_INTERVAL = "30 seconds";
const MAX_POLLS = 20; // ≈ 10 minutes

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 1000);

type Context = NonNullable<Awaited<ReturnType<typeof extractionContext>>>;

export class MemoryWorkflow extends WorkflowEntrypoint<Env, MemoryParams> {
  async run(event: Readonly<WorkflowEvent<MemoryParams>>, step: WorkflowStep) {
    const { extractionId } = event.payload;
    const env = this.env;
    let box: Box | null = null;

    try {
      const c = await step.do("load", async () => {
        const db = getDb(env);
        const x = await extractionContext(db, extractionId);
        if (!x || x.status !== "queued") return null;
        await markExtraction(db, extractionId, { status: "running", startedAt: new Date() });
        return x;
      });
      if (!c) return { skipped: true };
      const sb = agentBoxFor(env, `memory-${c.id}-${c.attempt}`);
      box = sb;

      const started = await step.do("ai:start", { retries: { limit: 1, delay: "10 seconds" } }, async () => startExtraction(env, sb, c));
      if (!started.ok) throw new Error(started.error);

      let outcome: { state: string; exitCode?: number } = { state: "running" };
      for (let i = 0; i < MAX_POLLS && outcome.state === "running"; i++) {
        await step.sleep(`ai:wait:${i}`, POLL_INTERVAL);
        outcome = await step.do(`ai:poll:${i}`, async () => {
          const s = await sb.taskState(TASK_DIR);
          return s.state === "exited" ? { state: "exited", exitCode: s.exitCode } : { state: s.state };
        });
      }
      const result = await step.do("ai:collect", async () => collectExtraction(env, sb, c, started.changedPaths, outcome));
      await step.do("cleanup", async () => {
        await sb.destroy();
        return true;
      });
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
      return { failed: true, error: message };
    }
  }
}

async function startExtraction(
  env: Env,
  sb: Box,
  c: Context,
): Promise<{ ok: true; changedPaths: string[] } | { ok: false; error: string }> {
  const db = getDb(env);
  const diff = await (await env.ARTIFACTS.get(`runs/${c.runId}/pr.diff`))?.text();
  if (!diff) return { ok: false, error: `The diff of #${c.prNumber}'s review is no longer stored.` };
  const files = (await (await env.ARTIFACTS.get(`runs/${c.runId}/files.json`))?.json()) as ChangedFile[] | undefined;
  const changedPaths = files
    ? files.filter((f) => f.status !== "removed").map((f) => f.path)
    : Object.keys(((await (await env.ARTIFACTS.get(`runs/${c.runId}/diff.json`))?.json()) as Record<string, unknown>) ?? {});

  await sb.start();
  const provider = c.agent as AgentProvider;
  const access = await prepareAgentAccess(env, db, sb, c.userId, provider);
  if (!access.ok) return { ok: false, error: access.error };

  await sb.writeText(DIFF_PATH, diff);
  await sb.writeText(
    PROMPT_PATH,
    buildMemoryPrompt({ repoFullName: c.fullName, prNumber: c.prNumber, prTitle: c.prTitle, headSha: c.headSha, changedFiles: changedPaths }),
  );
  const inv = agentInvocation(provider, access.kind, c.agentModel, access.keyStandIn, MEMORY_TASK);
  if (provider === "codex") await sb.exec(["mkdir", "-p", CODEX_HOME]);
  if (provider === "cursor") await sb.writeText(CURSOR_CONFIG_PATH, CURSOR_CLI_CONFIG);
  // From here until ai:collect the sandbox reaches only the model API.
  await sb.setEgress(access.egress);
  await sb.startTask(TASK_DIR, inv.argv, { cwd: WORK_DIR, env: { ...inv.env, ...access.env } });
  await markCredentialUsed(db, access.credentialId);
  return { ok: true, changedPaths };
}

async function collectExtraction(
  env: Env,
  sb: Box,
  c: Context,
  changedPaths: string[],
  outcome: { state: string; exitCode?: number },
): Promise<{ candidates: number; rejected: number }> {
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
  await saveExtraction(db, { id: c.id, repositoryId: c.repositoryId, prNumber: c.prNumber, headSha: c.headSha, accepted, rejected });
  return { candidates: accepted.length, rejected: rejected.length };
}
