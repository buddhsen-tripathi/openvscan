import { type AgentProvider, type CodexLogin, AGENT_INFO, type CredentialKind, openSecret } from "@openvscan/core";
import { and, eq } from "drizzle-orm";
import { CODEX_HOME } from "./agent";
import type { Box } from "./box";
import { CodexLoginRejected, sandboxAuthFile, usableCodexLogin } from "./codex";
import { CursorKeyRejected, cursorAccessToken, sandboxCursorToken } from "./cursor";
import { type Db, schema } from "./db";
import type { EgressPolicy } from "./outbound";

/**
 * The repository owner's agent credential, made ready for one sandbox: the
 * real secret goes into the egress policy only, and the sandbox gets
 * placeholders. Shared by the review and memory extraction.
 */
export type AgentAccess =
  | {
      ok: true;
      credentialId: string;
      kind: CredentialKind;
      egress: EgressPolicy;
      /** Placeholders for the agent's environment. */
      env: Record<string, string>;
      /** Stand-in for an API key or token, when the backend provides one. */
      keyStandIn: string | undefined;
    }
  | { ok: false; error: string };

export async function prepareAgentAccess(
  env: Env,
  db: Db,
  sb: Box,
  userId: string,
  provider: AgentProvider,
): Promise<AgentAccess> {
  const cred = await db.query.agentCredential.findFirst({
    where: and(eq(schema.agentCredential.userId, userId), eq(schema.agentCredential.provider, provider)),
  });
  if (!cred) {
    return { ok: false, error: `No ${AGENT_INFO[provider].label} credential configured. Add one in Settings → AI agents.` };
  }
  if (!env.CREDENTIALS_KEY) throw new Error("CREDENTIALS_KEY is not set on the engine");
  const kind = cred.kind;
  const agentEnv: Record<string, string> = {};
  let egress: EgressPolicy;
  let keyStandIn: string | undefined;
  if (kind === "codex_chatgpt_login") {
    let login: CodexLogin;
    try {
      login = await usableCodexLogin(db, env.CREDENTIALS_KEY, cred);
    } catch (err) {
      if (err instanceof CodexLoginRejected) return { ok: false, error: err.message };
      throw err;
    }
    const standIn = await sb.credentialStandIn(kind, login.accessToken);
    await sb.writeText(`${CODEX_HOME}/auth.json`, sandboxAuthFile(login, Date.now(), standIn ?? undefined));
    egress = { phase: "agent", kind, secret: login.accessToken, accountId: login.accountId };
  } else if (kind === "cursor_api_key") {
    const apiKey = await openSecret(env.CREDENTIALS_KEY, { ciphertext: cred.ciphertext, iv: cred.iv }, cred.id);
    let accessToken: string;
    try {
      accessToken = await cursorAccessToken(apiKey);
    } catch (err) {
      if (err instanceof CursorKeyRejected) return { ok: false, error: err.message };
      throw err;
    }
    const placeholder = (await sb.credentialStandIn(kind, accessToken)) ?? sandboxCursorToken(accessToken);
    egress = { phase: "agent", kind, secret: accessToken, placeholder };
    agentEnv.CURSOR_AUTH_TOKEN = placeholder;
  } else {
    const secret = await openSecret(env.CREDENTIALS_KEY, { ciphertext: cred.ciphertext, iv: cred.iv }, cred.id);
    egress = { phase: "agent", kind, secret };
    keyStandIn = (await sb.credentialStandIn(kind, secret)) ?? undefined;
  }
  return { ok: true, credentialId: cred.id, kind, egress, env: agentEnv, keyStandIn };
}

export async function markCredentialUsed(db: Db, credentialId: string): Promise<void> {
  await db.update(schema.agentCredential).set({ lastUsedAt: new Date() }).where(eq(schema.agentCredential.id, credentialId));
}
