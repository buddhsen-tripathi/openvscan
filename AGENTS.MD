# OpenVScan — AI Agent Context Guide

## What it is

OpenVScan is an open-source **security review for GitHub pull requests**. It is
not a general CI system. On each PR it:
1. runs open-source scanners in a sandbox (a Cloudflare container, or a
   Daytona sandbox when the deployment has a Daytona key),
2. has a headless coding agent triage the findings and review the diff, using
   the repo owner's own Claude Code, Codex or Cursor credential,
3. publishes a check run, inline review comments and a sticky summary comment
   to the PR, and shows everything in the dashboard.

It is self-hostable and also offered as a hosted cloud, like PostHog. Scope is
**GitHub PRs only**: the old ad-hoc "projects" feature was removed.

- Repository: https://github.com/Buddhsen-tripathi/openvscan
- License: AGPL-3.0-only

## Architecture (all Cloudflare)

| Part | Path | Responsibility |
|------|------|----------------|
| Web Worker `openvscan-web` | `web/` | TanStack Start UI, sign-in pages over the WorkOS API (plain fetch, no SDK), server functions, GitHub account linking, GitHub webhook + install callback, encrypted credential storage, remote MCP server (`/mcp`). Inserts `run` rows and calls the engine. |
| Engine Worker `openvscan-engine` | `engine/` | `EngineApi` RPC entrypoint, `ReviewWorkflow` (Cloudflare Workflow), `ScanSandbox` (Durable Object + Container), `Outbound` (egress policy proxy). Owns every write to a run after creation. |
| `@openvscan/core` | `packages/core` | Enums (statuses, phases, severities, scanners, credential kinds), review policy (`policy.ts`: triggers, models, focus presets, path globs, PR commands), severity helpers, agent review zod schema, AES-GCM `sealSecret`/`openSecret`, Codex `auth.json` parsing (`codex.ts`), review skills (`skills.ts` normalisation/frontmatter/URL rules, `skill-import.ts`, `builtin-skills.ts`), `EngineRpc` interface. |
| `@openvscan/db` | `packages/db` | Drizzle `sqlite-core` schema + D1 migrations (shared by both Workers). |
| `@openvscan/memory` | `packages/memory` | Repository memory (opt-in per repo): `record.ts` (`recordReview`, `recordPullRequestClosed`, `setMemoryEnabled`, `memoryStatus`, `deleteMemory`), `items.ts` (observations: engine fixes/patterns, `actOnItem`, `addObservation`, `actOnFinding`, sweeps, staleness), `extraction.ts` (`requestExtraction`, `saveExtraction`), `snapshot.ts` / `rewind.ts` (read-only reports + Markdown); pure rules in `logic.ts` (`collapseRunFindings`, `fixedByMerge`, `coveragePeriods`, `recurringPatterns`, `validateProposals`). Used by both Workers. |
| `@openvscan/github` | `packages/github` | Octokit App auth, webhook verify, scoped read-only tokens, check runs, reviews, summary comment upsert. Only this package imports octokit. |

All packages are **source-only** (exports point at `src/index.ts`); there is no
package build step.

### Run lifecycle

```
pull_request webhook ─► web: upsert pull_request, dedupe by head sha,
                        cancel superseded runs, insert run (policy snapshot),
                        ENGINE.startRun(runId)
engine ReviewWorkflow (id = runId), each step durable + retried:
  load → github:check-run → github:diff (PR files → R2 diff.json / pr.diff / files.json)
  → sandbox:checkout (git fetch head sha; a PR also fetches its own commits,
    --shallow-exclude=base then --deepen=1, and writes HISTORY_RANGE for
    Gitleaks; falls back to depth 1; egress = checkout)
  → scan:plan (PR: skip scanners whose SCANNER_INFO triggers match no changed file)
  → scan:<opengrep|osv|gitleaks|trivy|zizmor|poutine|spectral>
    (egress = spec.egress; raw → R2;
    parsed → finding)
  → ai:start (decrypt credential, write PROMPT.md + findings + review
              skills + repository memory, egress = agent, start agent as a
              detached task)
  → ai:wait:i / ai:poll:i (sleep 30s, poll, honour cancel)  ×≤50
  → ai:collect (lock egress, validate review.json, apply triage, add AI findings)
    (an AI error → ai:failed: lock egress, record ai_error, keep going)
  → publish (check run + annotations, inline review, summary comment, conclusion)
  → cleanup (destroy sandbox)
  on any error → fail step: run failed, check neutral, sandbox destroyed
```

Cancellation: web sets `run.cancel_requested` and calls
`ENGINE.cancelRun(runId)`. That terminates the workflow instance, destroys the
sandbox and marks the check cancelled. The workflow also re-checks the flag
between phases.

Conclusion (`isBlocking` in `packages/core/src/severity.ts`, shared by the
engine and the dashboard): **fail** when any finding meets all of:
- severity is at or above `run.fail_on`,
- on a PR, it is in the diff (`in_diff`); manual branch runs count everything,
- `ai_verdict` is not `false_positive`, except that the AI can't dismiss a
  Gitleaks secret or an OSV `MAL-` malicious package (`aiMayDismiss`).

Otherwise the conclusion is **pass**, unless a finding would have blocked but
for an AI dismissal (`isOverruled`): then **neutral**, and the summary lists
it. The AI also can't lower a finding's severity across `fail_on`
(`ai:collect`). If `fail_on = "never"` it is always **neutral**.

PRs from authors without write access (`outsiderNote` in the webhook: not
OWNER/MEMBER/COLLABORATOR with push, or a bot) get scanners only, with
`run.ai_skipped` set; a writer's `@<app> review` runs the AI.

### Sandbox egress model (`engine/src/outbound.ts`, `engine/src/sandbox.ts`)

- The container starts with `enableInternet: false`. All HTTP(S) traffic is
  intercepted and handled by `Outbound`, a `WorkerEntrypoint` whose `props`
  carry the current `EgressPolicy`.
- Phases:
  - `locked`: nothing.
  - `checkout`: git-upload-pack for one repo; adds a read-only token scoped to
    that single repo.
  - `scan`: OSV-Scanner's lookups on `api.osv.dev` only (`scanAllowed`).
  - `agent`: model calls only (`egress-rules.ts`: no files, batches,
    stored responses or key minting) on `api.anthropic.com`,
    `api.openai.com`, or `chatgpt.com`
    `/backend-api/codex/*` (plus the account lookup and, for access tokens,
    `auth.openai.com` whoami), or `*.cursor.sh` except `/auth` and `/oauth`
    only; swaps the
    placeholder credential for the real one.
- **Never put secrets in the container env or in DO storage.** Policies exist
  only in memory, for the container's lifetime. The agent gets placeholder
  keys.
- The CA for interception is at
  `/etc/cloudflare/certs/cloudflare-containers-ca.crt` (see `TRUST_ENV`).
- Long commands (the agent) run through `container/scripts/task.sh`, which
  detaches the command and returns once its pid file exists, so a launch
  failure throws. `taskState()` reads
  `pid` / `exit-code` / `stdout.log` / `stderr.log` in the task dir.

### Sandbox backends (`engine/src/box.ts`, `engine/src/daytona.ts`)

- The workflow talks to `Box`; `runBoxes(env, runId)` (in `sandbox.ts`)
  returns `{ scan, agent, all }`. `cloudflareBox` wraps the `ScanSandbox`
  stub; `DaytonaBox` drives Daytona's REST + toolbox APIs with `fetch` (no
  SDK).
- Choice (`sandboxConfig`): `SANDBOX_PROVIDER` = `cloudflare` | `daytona`;
  empty means Daytona iff the `DAYTONA_API_KEY` secret is set.
  `DAYTONA_MODE`:
  - `hybrid` (default, any Daytona tier): checkout + scanners on Daytona, AI
    step on Cloudflare (`scan` and `agent` boxes differ; the Daytona sandbox
    is destroyed in `scan:stats`). No secrets on Daytona; network is the
    tier's fixed allowlist, `setEgress` is a no-op and throws for `agent`.
  - `full` (Tier 3+): everything on Daytona. `setEgress` maps phases to
    `network-settings` (`networkFor`); the credential becomes a per-run
    Daytona secret (`credentialStandIn`: `splitCredential` keeps only a key
    prefix or JWT header+claims visible), attached for the agent step and
    deleted by `lockEgress`. Sandboxes are created with an inert secret so
    attaching later needs no restart.
- Daytona checkout is a codeload tarball URL from `repoTarballUrl` (no token
  in the sandbox, no `.git`). Checkout writes `CHECKOUT_MARKER`;
  `ensureRepo` re-checks out when it is missing.
- Daytona commands go through `process/execute` as base64 (`wrapCommand`);
  anything over 60s runs detached via `task.sh` and is polled.
- Snapshot: `engine/scripts/daytona-snapshot.sh` (same Dockerfile). Docs:
  `web/content/docs/daytona.mdx`.
- Users' own Daytona keys (`sandbox_account`): with a weekly limit set
  (`FREE_REVIEWS_PER_WEEK`, web), `createAndStartRun` marks a run
  `sandbox = "user_daytona"` when the repo owner has a key whose snapshot
  isn't `failed`; `runBoxes` then uses a hybrid `DaytonaBox` on their key.
  `prepareUserSandbox` (`user-sandbox.ts`, RPC `prepareSandbox`) creates
  snapshot `openvscan-sandbox-<tag>` in their org from the public GHCR image
  `USER_SANDBOX_IMAGE` (`.github/workflows/sandbox-image.yml`, tag = first 12
  of `git rev-parse HEAD:engine/container`, set by `engine/scripts/deploy.sh`);
  the workflow waits on it in `sandbox:image:i` steps before checkout.
- Weekly limit (`web/lib/quota.ts`): rolling 7 days per repo owner, counting
  runs with `sandbox IS NULL`. The number is `user.review_limit` (set by an
  operator in D1), else `FREE_REVIEWS_PER_WEEK` (`accountLimit`). Checked before superseded runs are cancelled
  (webhook posts a neutral "Weekly review limit reached" check; comment
  replies; manual/rerun throw `ReviewLimitError`). Unset = no limit.

### Auth and MCP (`web/lib/auth.ts`, `web/lib/github-account.ts`, `web/lib/mcp.ts`)

- Sign-in pages are ours (`components/auth/AuthShell.tsx`): `/signin`,
  `/signup`, `/forgot-password`, `/reset-password?token=`. Server fns in
  `web/lib/auth-server.ts` call WorkOS's password grant, user create,
  email-verification code grant and password reset; results are returned
  (not thrown) as `{ok, redirect} | {error} | {verify, email}`. On
  `email_verification_required` the pending token goes in the sealed
  `ovs_pending` cookie (10 min) and the page shows a code step. Rate limits:
  `AUTH_IP_LIMITER` (20/min) and `AUTH_EMAIL_LIMITER` (5/min) bindings.
  Forgot password always reports success. The WorkOS env's Password reset URL
  must be `<origin>/reset-password`.
- GitHub sign-in: `/api/auth/signin?redirect=` → WorkOS
  `user_management/authorize` → `/api/auth/callback` (state cookie, code
  exchange, `upsertUser`); failures go to `/signin?error=<code>`. Sign-out
  is POST `/api/auth/signout` → WorkOS logout, `return_to` = origin.
- Session: cookie `ovs_session` = WorkOS access + refresh token, sealed with
  `CREDENTIALS_KEY`. Access JWT (~5 min) verified against WorkOS JWKS per
  request, refreshed when expired. No session table. Sessions list/revoke,
  profile update and account delete (needs `auth_time` within 24h) call the
  WorkOS API (`web/lib/account-server.ts`).
- Redirect URIs use `VITE_APP_URL` in production and the request origin in
  dev (`appOrigin`), so dev is pinned to port 3000.
- GitHub link is separate from sign-in: the GitHub App's own OAuth client,
  `/api/github/link` → `/api/github/link/callback`. GitHub App user tokens
  (8h, refreshed) are sealed in `github_account`; `verifyInstallationAdmin`
  (`web/lib/github.ts`) uses them. Signing in with GitHub links it too when
  WorkOS's GitHub connection uses the App's client and returns OAuth tokens.
- MCP: POST `/mcp` (Streamable HTTP, stateless JSON). Off (404) without
  `WORKOS_AUTHKIT_DOMAIN`. Bearer JWT verified against
  `<authkit>/oauth2/jwks`, issuer = AuthKit domain, audience = `<origin>/mcp` or
  `WORKOS_CLIENT_ID` (AuthKit's default without a resource indicator);
  `sub_profile: ai_agent` is refused. 401 points at
  `/.well-known/oauth-protected-resource` (`web/src/routes/[.]well-known/$.ts`,
  which also proxies AuthKit's `oauth-authorization-server`). Tools run as
  the user via `runAsUser` and the same server fns as the dashboard.
  Docs: `web/content/docs/mcp.mdx`.

### Data model (`packages/db/src/schema`)

- `auth.ts`:
  - `user`: `id` is the WorkOS user id; mirrors the WorkOS profile.
    `review_limit`: this account's weekly limit (null = default); never
    written by sign-in.
  - `github_account`: one per user and per GitHub id. Sealed
    `{ accessToken, refreshToken }`, AAD = row id, plus `expires_at`.
- `github.ts`:
  - `github_installation`
  - `repository`: per-repo policy (`review_trigger`, `skip_drafts`,
    `base_branches`, `ignore_paths`, `focus`, `skills`, `scanners`,
    `agent`, `agent_model`, `instructions`, `fail_on`). `skills` is a JSON
    array of skill ids in selection order: the owner's `review_skill` ids
    or `builtin:<slug>`.
  - `agent_credential`: one per (user, provider). Holds the ciphertext and IV;
    the row id is used as AAD.
  - `sandbox_account`: one per user, their sealed Daytona key (AAD = row id)
    and `snapshot_state` (`preparing` / `ready` / `failed`).
- `skills.ts`:
  - `review_skill`: one user's skill (`name` unique per user,
    `description`, `body` without frontmatter, `source` paste/upload/url,
    `source_url`, `sha256` of the body). A normalised snapshot: imports are
    never re-fetched. Deleting one removes its id from the user's
    repositories (`deleteSkill`).
- `review.ts`:
  - `pull_request`: `paused` is set by the `pause` comment command
  - `run`: status, phase, conclusion, a policy snapshot (including
    `skills`), AI summary and risk, counts, and GitHub ids. `sandbox` is
    null (hosted, counts toward the limit) or `user_daytona`
  - `finding`: `source` is a scanner or `ai`. Also `in_diff`, `fingerprint`,
    `ai_verdict` and `ai_reasoning`.
  - `run_log`
- `memory.ts` (repository memory, all keyed by `repository_id`, cascade):
  - `memory_settings`: `enabled` (default off) and `revision` for
    compare-and-set toggles.
  - `memory_event`: append-only journal (`memory_enabled/disabled/cleared`,
    `review_completed`, `review_context`, `pr_merged`, `pr_closed`); unique
    `(repository_id, idempotency_key)` makes replays no-ops.
  - `memory_finding`: one row per finding fingerprint: first/last seen,
    `run_count`, `pr_numbers`, `status` open/resolved, `recurrences`,
    `resolution = fixed_in_pr` only when `fixedByMerge` holds (earlier
    review of the PR reported it; final review of the merged head ran that
    scanner `ok` without it; not AI; not ignored).
    `introduced_pr_number` = first PR whose diff it sat on (`in_diff`).
    `human_verdict` is a maintainer's verdict: context, never a suppression.
  - `memory_item` + `memory_version` (immutable text, one row per edit) +
    `memory_evidence` (PRs, commits, fingerprints, file ranges;
    `supports`/`contradicts`): observations of type `remediation`,
    `recurring_pattern` (engine, verified), `convention`, `architecture`
    (maintainer = verified, agent = `candidate`). Status candidate →
    verified/rejected, verified → stale/archived. An item with a
    `dedupe_key` has its id derived from it (`itemIdFor`), so re-writing a
    draft is a no-op on every primary key. Maintainer actions compare-and-set
    on `current_version` + `status` (`MemoryItemConflictError`). Only
    `verified` items may ever reach a reviewer.
  - `memory_feedback`: audit trail of item/finding actions; kept on item
    delete with the reason dropped.
  - Import: turning memory on calls `ENGINE.importMemory(repo, revision)`;
    `MemoryWorkflow` (`kind: "import"`, instance `import-<repo>-<rev>`)
    replays stored completed runs and PR closes of the last 365 days (≤5000
    runs) in time order (`importPlan` → `importSteps` in chunks of 20 →
    `finishImport`: patterns + `memory_imported` event). AI-free and
    idempotent. `pull_request.closed_at` / `merge_commit_sha` (webhook)
    order the merges; older PRs fall back to `updated_at`.
  - `memory_extraction`: one per merged PR, on request ("Learn", "Learn
    from the last N" ≤50) or automatically on merge when
    `memory_settings.auto_learn` (`queueOnMerge`). A per-repo queue:
    `claimNextExtraction` atomically moves the oldest `queued` to
    `running` only when none runs (stuck >30 min → failed);
    `ENGINE.runMemoryQueue(repo)` starts it and each finished extraction
    starts the next. `MemoryWorkflow`
    (engine, `MEMORY_WORKFLOW`, instance `<id>-<attempt>`) gives the repo's
    agent `pr.diff` of the final review of the merged head, a checkout of
    the default branch's current head (`checkout`, egress = checkout, then
    agent) and `existing-notes.json` (`existingNotes`: candidate, verified
    and stale conventions/architecture, ≤200, as `n1`…), reads
    `memory.json` (`MemoryProposalSchema`), keeps what `validateProposals`
    passes (evidence in changed files; no links, directives or credentials;
    ≤10) as candidates. `outdated` handles (≤20, `outdatedTargets`) get a
    `contradicts` evidence row; a verified one turns stale. Raw output is
    not kept.
  - Retrieval (`retrieve.ts`, at `ai:start` via `loadReviewMemory`): only
    when enabled; `selectNotes` (deterministic: finding rule/CWE tag >
    scope path covers a changed file > repo-wide; no remote remediations;
    ≤100 notes / 40000 chars) over `verified` items, plus per-fingerprint
    `history` (maintainer verdict, fixed before and back) on the findings
    JSON. PROMPT.md fences notes in `<repository_memory>` as context that
    never decides a finding. Journaled as `review_context` (`context:<runId>`,
    ids + versions only). Errors are logged; the review goes on without it.
    Recurring patterns use scanner findings only (no AI text).
  - Writes: engine step `memory:record` after `publish` (errors are logged,
    never fail the run; also sweeps expired candidates/verified notes and
    re-derives patterns); web webhook on `pull_request.closed` (fixes,
    remediation items, stale items via the final run's R2 `files.json`).
    Each is one D1 batch (a transaction) guarded by the journal key.
  - Reports (read-only, no model; Memory tab, `getMemorySnapshot` /
    `getMemoryRewind`, MCP `get_memory_snapshot` / `get_memory_rewind`):
    `buildSnapshot` lists verified notes by type (caps
    `snapshotNotes`/`snapshotFixes`), stale ones as "needs a look", each
    with its basis (engine / maintainer / agent proposal a maintainer
    confirmed) and evidence links, plus open findings by `componentOf`. An
    `asOf` date drops later items, versions (v1 counts from `first_seen_at`,
    since an import writes it later), evidence and findings; a fix that came
    back counts as fixed unless a run by `asOf` reported it after the fix;
    statuses are today's. `buildRewind` (≤ `rewindDays`) counts from the
    journal (`review_completed` runs vs distinct PRs, `pr_merged.fixed`),
    `memory_finding` (new by `first_seen_at`, verdicts by `human_verdict_at`,
    AI-only dismissals) and `memory_feedback`; coverage = on-periods ∪
    import windows since the last `memory_cleared`; caveats for gaps,
    differing scanners, AI failures, unverifiable merges. Nothing per person.
- `integer({ mode: "timestamp" })` stores epoch **seconds**.
- Read every generated migration. For a changed default or constraint,
  drizzle-kit rebuilds the table (`DROP TABLE` + rename). D1 ignores
  `PRAGMA foreign_keys=OFF`, so dropping `repository` would cascade-delete
  pull requests and runs. Write a data-only custom migration
  (`drizzle-kit generate --custom`) and keep the default in code instead.
- D1 allows 100 bound params per statement, so multi-row inserts and large
  `IN` lists are chunked (`chunk()` from `@openvscan/db`; `batchAll()` in
  `engine/src/db.ts` runs statements in batches of 50).
- `finding.commented` marks findings posted as inline comments; later runs on
  the same PR skip those fingerprints.

### Agents (`engine/src/agent.ts`)

- **Claude Code:**
  ```
  claude --print --output-format stream-json --verbose \
    --dangerously-skip-permissions --no-session-persistence
  ```
  Set `IS_SANDBOX=1`, plus a placeholder `CLAUDE_CODE_OAUTH_TOKEN` or
  `ANTHROPIC_API_KEY`.
- **Codex:**
  ```
  codex exec --json --ephemeral --skip-git-repo-check \
    --dangerously-bypass-approvals-and-sandbox
  ```
  `CODEX_HOME=/workspace/.codex`, plus a placeholder `OPENAI_API_KEY`
  (API key), `CODEX_ACCESS_TOKEN=at-…` (Business/Enterprise) or a
  placeholder `auth.json` (ChatGPT login: unsigned JWTs with a far-future
  exp, so Codex never refreshes). `engine/src/codex.ts` refreshes the real
  ChatGPT login before the agent starts and saves the rotated tokens with
  compare-and-swap on the ciphertext (refresh tokens are single-use).
- **Cursor:**
  ```
  cursor-agent --print --output-format stream-json --force \
    --sandbox disabled --trust --workspace /workspace/.openvscan
  ```
  The CLI would trade `CURSOR_API_KEY` for live access and refresh tokens,
  so `engine/src/cursor.ts` does the trade per run and the sandbox gets an
  unsigned placeholder `CURSOR_AUTH_TOKEN` (far-future exp). `Outbound`
  replaces it wherever it appears in a request header.
- The agent runs with cwd `/workspace/.openvscan`, outside the checkout at
  `/workspace/repo`, so the PR's `CLAUDE.md`, `AGENTS.md`, `.claude/` hooks
  and `.mcp.json` are never loaded.
- Review skills (`web/content/docs/review-skills.mdx`): at `ai:start`
  `loadRunSkills` (workflow.ts) loads the run's `skills` snapshot, built-ins
  from core and user skills by id AND repository owner, keeps them within
  `SKILL_LIMITS.runBudget` (120 KB, selection order) and logs loaded,
  skipped and missing ones. `planSkillFiles` (agent.ts) writes
  `/workspace/.openvscan/skills/<slug>/SKILL.md`, plus
  `.claude/skills/<slug>/SKILL.md` for Claude Code's native loading, and
  PROMPT.md gets a "Review skills (trusted, from the repository owner)"
  section. Skill text is normalised on save (`normalizeSkill`: invisible,
  bidi and tag characters stripped, CRLF, caps). URL import
  (`previewSkillUrl` → `importSkillFromUrl`) is server-side: https,
  allowlisted hosts (GitHub, raw, gists, skills.sh), manual redirects to
  allowlisted hosts only, 10s, 64 KB, text only; skills.sh pages map to the
  repo's SKILL.md with that frontmatter name.
- The prompt fences PR title, body and file list as untrusted. The agent's only output is
  `/workspace/.openvscan/review.json`, validated against `AgentReviewSchema`.
  Triage verdicts are accepted only for finding ids that were given to the
  agent.

## Key files

| File | Purpose |
|------|---------|
| `web/lib/auth.ts` | WorkOS API, authorize URL, session cookie seal/verify/refresh, MCP token verify |
| `web/lib/github-account.ts` | GitHub link: OAuth code exchange, sealed token storage and refresh |
| `web/lib/mcp.ts` | MCP server and its tools |
| `web/lib/runs.ts` | `createAndStartRun`, `requestCancel`, cancel helpers |
| `web/lib/server.ts` | overview, runs, rerun/cancel, credentials server fns |
| `web/lib/account-server.ts` | account page: profile, GitHub link/unlink, WorkOS sessions, delete account |
| `web/lib/github-server.ts` | connect/list/configure repositories, manual run |
| `web/lib/quota.ts` | weekly review limit (`reviewAllowance`, `limitMessage`) |
| `web/lib/sandbox-server.ts` | Settings → Review limit: save/remove a Daytona key, follow its snapshot |
| `web/lib/skills-server.ts` | review skills: list/get/save/delete, URL preview, repository selection checks |
| `web/src/routes/api/github/webhook.ts` | `pull_request` (per-repo `review_trigger`), `issue_comment` (`@<app> review/pause/resume/help`, write access only), `check_run` (re-run), installation events |
| `web/src/routes/api/github/setup.ts` | install callback (`syncInstallation`: personal owner or org admin only; first owner keeps it) |
| `engine/src/workflow.ts` | the pipeline |
| `engine/src/memory-workflow.ts` | `MemoryWorkflow`: extraction (prompt in `memory-agent.ts`) and import of past reviews; `startNextExtraction` |
| `engine/src/credential.ts` | `prepareAgentAccess`: the owner's agent credential → egress policy + sandbox placeholders (review and extraction) |
| `web/lib/memory-server.ts` | Memory tab: status, observations, finding verdicts, learn from a merged PR |
| `engine/src/scanners/` | one file per scanner (`ScannerSpec`: argv, ok exit codes, egress, parser); `index.ts` registry, `skipReason`, cap 500/scanner |
| `engine/src/diff.ts` | PR patch → commentable lines, `in_diff`, unified diff for the agent |
| `engine/src/report.ts` | conclusion, check output, annotations, inline comments, summary markdown (sanitized) |
| `engine/src/dev.ts` | `/__dev/scan`, `/__dev/agent`, `/__dev/daytona`, `/__dev/destroy` (only with `DEV_ROUTES=true`) |
| `engine/container/Dockerfile` | scanners + agents image; binaries pinned by SHA-256; OpenGrep rules curated at build (`container/rules/curate.py`, `prune.sh`) |

## Commands

```bash
pnpm install
pnpm typecheck            # all packages
pnpm test                 # engine vitest
pnpm lint                 # biome (web)
pnpm db:generate          # drizzle-kit → packages/db/migrations
pnpm db:migrate:local     # apply to local D1 (web/.wrangler/state, shared with engine dev)
pnpm dev:engine           # wrangler dev, needs Docker; add --var DEV_ROUTES:true for /__dev
pnpm dev:web              # vite + cloudflare plugin
pnpm run deploy           # engine, then web (`pnpm deploy` alone is a pnpm built-in)
```

## Configuration

- **Secrets, both Workers:** `CREDENTIALS_KEY` must be identical in both (32
  random bytes, base64). Both also need `GITHUB_APP_ID` and
  `GITHUB_APP_PRIVATE_KEY`.
  On the web Worker `CREDENTIALS_KEY` also seals the session cookie and
  `github_account` tokens; rotating it signs everyone out.
- **Secrets, web only:** `WORKOS_CLIENT_ID`, `WORKOS_API_KEY`, `GITHUB_APP_SLUG`,
  `GITHUB_WEBHOOK_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`.
  Optional `FREE_REVIEWS_PER_WEEK` (the hosted service sets 10; the
  default, overridden per account by `user.review_limit`).
- **Web vars** (`web/wrangler.jsonc`): `VITE_APP_URL` (public origin),
  `WORKOS_AUTHKIT_DOMAIN` (MCP only; empty turns `/mcp`
  off).
- **WorkOS dashboard** (per application, Redirects tab): redirect URI
  `<origin>/api/auth/callback`, default Sign-out URI `<origin>/`, Password
  reset URL `<origin>/reset-password`, Initiate login URI `<origin>/signin`.
  Only redirect URIs have a REST API; the rest are dashboard settings. Email
  verification is always on in WorkOS (GitHub sign-ins included), so the
  callback hands `email_verification_required` to the `/signin?verify=1`
  code step; for MCP, CIMD and/or DCR enabled (`<origin>/mcp` as a
  resource indicator is optional). Migration `0006_workos_auth` deleted all users
  (fresh start).
- **Engine vars** (`engine/wrangler.jsonc`): `APP_URL`, `SANDBOX_INSTANCE`
  (default `standard-2`), `DEV_ROUTES`, `SANDBOX_PROVIDER`, `DAYTONA_MODE`,
  `DAYTONA_SNAPSHOT`, `DAYTONA_API_URL`, `DAYTONA_TARGET`,
  `USER_SANDBOX_IMAGE` (set by `scripts/deploy.sh`). Optional secret
  `DAYTONA_API_KEY` (typed in `engine/src/env.d.ts`).
- **GitHub App:**
  - Permissions: Checks rw, Pull requests rw, Contents r, Issues r (for the
    Issue comment event), Metadata r;
    org Members r (org-admin check on install); account Email addresses r
    (WorkOS reads it on GitHub sign-in).
  - Callback URLs: `<origin>/api/github/link/callback`, plus WorkOS's GitHub
    redirect URI when GitHub sign-in uses the App's client.
  - Events: Pull request, Issue comment, Check run, Repository (Installation and Installation repositories are sent automatically).

## Conventions and gotchas

- Do not add scanners or features that need open internet from the container
  without adding an explicit, phase-scoped rule in `Outbound`.
- Anything posted to GitHub goes through `sanitize()` in `report.ts`, which
  strips HTML and comments, neutralizes `@mentions`, escapes `[`/`]` (no
  images or links: GitHub fetches image URLs, which would leak private code)
  and breaks bare URLs and `#123` / `owner/repo#123` references.
- Workflow steps must be idempotent: they are retried and replayed. Delete
  and re-insert by `run_id` + source. Reuse saved GitHub ids
  (`check_run_id`, `review_id`, `summary_comment_id`).
- Do not include Semgrep registry rules; their license forbids this use.
- Rule packs: opengrep-rules (LGPL-2.1 + Commons Clause), GitLab sast-rules
  (MIT; `rules/lgpl` LGPL-3.0), Trail of Bits (AGPL-3.0), 0xdea (MIT).
- Scanners must not honour anything in the PR that could switch them off
  (config files, ignore files, suppression comments). Gitleaks reads a root
  `.gitleaksignore` regardless of flags, so its spec deletes it first.
- AI review uses the **repo owner's** credential. So it starts on its own
  only for PR authors with write access; anyone else's PR (forks, bots) gets
  scanners only until a writer comments `@<app> review`.
