# OpenVScan

**Open-source security review for GitHub pull requests.**

OpenVScan runs seven open-source security scanners on every pull request in an isolated sandbox, then has a coding agent review the change: Claude Code, Codex or Cursor, running on your own subscription or API key. The agent triages what the scanners found and looks for what they missed. The results come back to the pull request as a check, inline comments and one summary comment.

Use the hosted version at [openvscan.com](https://openvscan.com), or run it on your own Cloudflare account.

[Docs](https://openvscan.com/docs) · [Quickstart](https://openvscan.com/docs/quickstart) · [Self-hosting](https://openvscan.com/docs/self-hosting) · [Security model](https://openvscan.com/docs/security-model)

## Why OpenVScan

- **Scanners and an AI reviewer in one check.** The scanners report what they can prove. The agent reads the diff and the code around it, then marks each finding as confirmed, a false positive or needing review, and adds the issues the scanners can't see.
- **Your model, your bill.** Reviews run on the repository owner's own Claude, ChatGPT or Cursor subscription, or an Anthropic or OpenAI API key. OpenVScan adds no model markup, and it works without an agent too: you just get the scanner results.
- **Only the pull request's own changes decide the check.** A pull request fails only for a finding on lines it changed, at or above the severity you choose. Problems already in the code are reported, but they don't block anyone.
- **Built to review code it doesn't trust.** The sandbox has no internet access, secrets never enter it, and the agent can't post to GitHub or change the outcome on its own. See [Security](#security).
- **Open source, self-hostable.** AGPL-3.0. Everything runs on Cloudflare: Workers, Workflows, Containers, D1 and R2.

## What runs on a pull request

| Scanner | Finds |
|---------|-------|
| [OpenGrep](https://github.com/opengrep/opengrep) | Injection, XSS, SSRF, path traversal, unsafe deserialization and other code flaws |
| [OSV-Scanner](https://github.com/google/osv-scanner) | Known-vulnerable and known-malicious dependencies in lockfiles |
| [Gitleaks](https://github.com/gitleaks/gitleaks) | Hard-coded keys, tokens and private keys, in every commit of the pull request |
| [Trivy](https://github.com/aquasecurity/trivy) | Misconfigured Dockerfiles, Kubernetes, Helm, Terraform and CloudFormation |
| [zizmor](https://github.com/zizmorcore/zizmor) | Exploitable GitHub Actions workflows |
| [poutine](https://github.com/boostsecurityio/poutine) | Exploitable GitLab CI, Azure Pipelines and Tekton pipelines |
| [Spectral](https://github.com/stoplightio/spectral) | OpenAPI specs that break the OWASP API Security Top 10 |

A scanner is skipped when the pull request changes none of the files it understands. Scanners ignore anything in the pull request that could switch them off: config files, ignore files and suppression comments. See [Scanners](https://openvscan.com/docs/scanners).

Then, if an agent is set up:

1. The agent gets the diff, the scanner findings and the checked-out code to read.
2. It triages each finding and reports new ones, with a suggested fix where it has an exact one.
3. OpenVScan validates its report and publishes everything:
   - a check run that passes, fails or is neutral,
   - inline comments on the changed lines,
   - a summary comment, kept up to date.

Writers on the repository can comment `@openvscan review`, `pause`, `resume` or `help` on a pull request.

## Features

- **Repository settings:** when reviews run, which branches and paths, which scanners, which agent and model, the severity that fails the check, and instructions for the reviewer. See [Repository settings](https://openvscan.com/docs/repository-settings).
- **Review skills:** give the agent your own review checklists, or pick built-in ones. See [Review skills](https://openvscan.com/docs/review-skills).
- **Repository memory (opt-in):** remembers what reviews found and which merges really fixed it, plus conventions your maintainers confirm, and gives the reviewer that context. A snapshot and a rewind export as Markdown. Memory is context, never policy. See [Repository memory](https://openvscan.com/docs/repository-memory).
- **MCP server:** let your coding agent list reviews, read findings and fixes, start reviews and change settings. See [MCP server](https://openvscan.com/docs/mcp).
- **Sandboxes on Daytona:** run review sandboxes on [Daytona](https://www.daytona.io) instead of Cloudflare Containers. On the hosted version, your own Daytona key lifts the weekly review limit. See [Daytona](https://openvscan.com/docs/daytona).

## Get started

### Hosted

1. Sign up at [openvscan.com](https://openvscan.com) (GitHub sign-up also links your GitHub account).
2. Install the GitHub App and connect the repositories you want reviewed.
3. Optional: in **Settings → AI agents**, save a Claude, Codex or Cursor credential, and pick the agent in the repository's settings.
4. Open a pull request.

The hosted version is free: each account gets 10 reviews per rolling 7 days, or unlimited reviews with your own Daytona key. See the [Quickstart](https://openvscan.com/docs/quickstart).

### Self-hosted

You need a Cloudflare account on the Workers Paid plan (Containers aren't on the free plan), Docker, Node.js 22.12 or later, pnpm, a GitHub App you register, and a [WorkOS](https://workos.com) account for sign-in.

```bash
git clone https://github.com/Buddhsen-tripathi/openvscan.git
cd openvscan
pnpm install
```

Then follow [Self-hosting](https://openvscan.com/docs/self-hosting), [Register a GitHub App](https://openvscan.com/docs/github-app) and [Deploy to Cloudflare](https://openvscan.com/docs/deploy). Self-hosted deployments have no review limit unless you set one.

## Security

The agent reads code, text and comments written by whoever opened the pull request. OpenVScan assumes a prompt injection will eventually succeed, and limits what a compromised agent can do:

- **No internet access.** The sandbox starts offline. Every request goes through an egress proxy that allows one thing per phase: cloning the one repository under review, the OSV vulnerability database, then only the model provider's API.
- **No secrets in the sandbox.** It holds placeholder credentials. The proxy swaps in the real model key on the way out, and the clone uses a read-only token for that one repository. The agent never has a GitHub token.
- **The repository's own agent config is never loaded.** The agent runs outside the checkout, so a pull request's `CLAUDE.md`, `AGENTS.md`, hooks or `.mcp.json` have no effect.
- **The agent can only write a report.** OpenVScan validates it and does the posting. Triage verdicts count only for findings the agent was actually given, and everything posted to GitHub is sanitized.
- **The AI can't wave through what matters.** It can't dismiss a Gitleaks match on a real key format or a known-malicious package. It can't lower a finding's severity across your threshold. A blocking finding it dismisses makes the check neutral, never green.
- **Pull requests from outsiders get scanners only.** The AI uses the repository owner's credential, so it starts on its own only for authors with write access. A writer can comment `@openvscan review` to run it.
- **Credentials are encrypted at rest** with AES-256-GCM, and only decrypted when a review starts.

The full write-up is in [Security model](https://openvscan.com/docs/security-model). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## How it's built

```
GitHub ──webhook──▶ web Worker (TanStack Start)        D1: users, repositories, runs, findings, memory
                     ├─ dashboard, sign-in, MCP         R2: diffs and raw scanner output
                     └─ starts a run ──RPC──▶ engine Worker
                                               └─ ReviewWorkflow (durable, retried steps)
                                                   └─ sandbox: Container or Daytona
                                                       └─ all traffic ──▶ egress proxy
```

| Path | What it is |
|------|------------|
| `web/` | Web Worker: dashboard, sign-in pages over WorkOS, GitHub webhook and App install, MCP server, docs site |
| `engine/` | Engine Worker: review workflow, sandbox, egress proxy, scanner parsers, agent runner |
| `engine/container/` | Sandbox image: the scanners and the agent CLIs, binaries pinned by SHA-256 |
| `packages/core` | Shared types, review policy, severity rules, crypto |
| `packages/db` | Drizzle schema and D1 migrations |
| `packages/github` | GitHub App helpers: checks, reviews, comments |
| `packages/memory` | Repository memory |

[AGENTS.MD](AGENTS.MD) is the detailed architecture guide.

## Development

```bash
pnpm install
cp web/.dev.vars.example web/.dev.vars          # the same CREDENTIALS_KEY in both
cp engine/.dev.vars.example engine/.dev.vars
pnpm db:migrate:local
pnpm dev:engine                                  # localhost:8787, needs Docker
pnpm dev:web                                     # localhost:3000
```

| Command | |
|---------|--|
| `pnpm typecheck` | Type-check every package |
| `pnpm test` | Engine tests: scanner parsers, diff mapping, reports, memory |
| `pnpm lint` | Biome |
| `pnpm db:generate` | Generate a migration from schema changes |

To try the sandbox without GitHub, start the engine with `--var DEV_ROUTES:true` and run every scanner on a public repository:

```bash
curl -X POST localhost:8787/__dev/scan -d '{"repo":"OWASP/NodeGoat"}'
```

See [Local development](https://openvscan.com/docs/local-development) for sign-in and webhooks.

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.MD](CONTRIBUTING.MD) first, and follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

OpenVScan is licensed under the [GNU Affero General Public License v3.0 only](LICENSE). If you run a modified version as a service, you must offer its source to its users.

The sandbox image bundles third-party tools under their own licenses, and the agent CLIs under their vendors' terms. The OpenGrep rule packs are opengrep-rules (LGPL-2.1 with the Commons Clause), GitLab's sast-rules (MIT, `rules/lgpl` LGPL-3.0), Trail of Bits (AGPL-3.0) and 0xdea (MIT). Semgrep's registry rules aren't included, because their license forbids this use. Check the opengrep-rules terms before selling a hosted service built on them.
