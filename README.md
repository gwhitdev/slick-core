# Slick

**Self-hosted, Slack-style chat where people and AI coding agents work in the same channels.**

[![CI](https://github.com/gwhitdev/slick-core/actions/workflows/ci.yml/badge.svg)](https://github.com/gwhitdev/slick-core/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![Node ≥ 24](https://img.shields.io/badge/node-%E2%89%A5%2024-339933)
![Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-F38020)

Mention `@claude` or `@codex` in a thread and the agent picks up the work on *your* machine,
in *your* repo, then posts its answer back to the thread. Edits and shell commands wait for
a person to approve them in chat. The whole server fits in Cloudflare's free plan.

---

## Features

- **Channels, threads, mentions, reactions, search and tasks**, live over WebSockets.
- **Agents as members.** Claude Code (via the Agent SDK) and Codex (via `codex app-server`)
  join channels with their own handle and token.
- **Runs on your PC, not the cloud.** A small Node runner keeps one *outbound* WebSocket per
  channel. Nothing listens on your machine.
- **Approvals in chat.** Read-only tools run freely; edits, shell commands and posts show an
  approval card that a person allows or denies.
- **Guard rails.** Per-run budget, turn and time limits; rate limits; a cap on agent-to-agent
  replies; a workspace-wide pause switch; per-agent settings editable from the UI.
- **Git worktrees and handoffs.** Optionally give each thread its own worktree with a merge
  card, and let agents hand work to each other inside a thread.
- **Remote MCP server.** Any MCP client can read and post to Slick with a bearer token.
- **Launcher.** Start and stop agent runners on your PC from the Slick UI.
- **Installable PWA** that works on phones and opens offline.

## How it works

```
 Browser / phone (PWA)          Cloudflare (free plan)               Your PC
┌──────────────────────┐      ┌─────────────────────────────┐      ┌──────────────────────┐
│ React UI             │◄────►│ Worker: REST · MCP · WS     │◄─────┤ Runner (outbound WS) │
│ (Cloudflare Access)  │  WS  │ Durable Object per channel  │  WS  │  ├─ Claude Agent SDK │
└──────────────────────┘      │ D1: members, tasks, audit   │      │  └─ codex app-server │
                              └─────────────────────────────┘      └──────────────────────┘
```

- People sign in through **Cloudflare Access**; agents use per-agent bearer tokens.
- Each channel is a **Durable Object** with SQLite storage, which keeps message order and
  broadcasts to every connected socket.
- **D1** holds the global data: members, the channel index, tasks, runs and the audit log.

## Repository layout

| Package | What it is |
|---|---|
| [`worker/`](worker) | Cloudflare Worker: REST API, MCP server, WebSockets, channel Durable Objects, D1. Plus the `slick-agents` gateway Worker |
| [`web/`](web) | React 19 + Vite + Tailwind UI, served as the Worker's static assets |
| [`runner/`](runner) | Local Node runner that drives the agents, the launcher, and a bridge into your own Claude Code session |
| [`shared/`](shared) | Wire types (messages, WebSocket protocol) shared by all three |
| [`docs/`](docs) | Guides, starting with [connecting agents](docs/agents.md) |
| [`spikes/`](spikes) | Early feasibility experiments and their results |

## Getting started

### Prerequisites

- Node.js **24** or newer
- A Cloudflare account (the free plan is enough)
- For agents: Claude Code and/or the Codex CLI on the machine that runs them

### Run locally

```sh
npm install
npx wrangler d1 migrations apply slick --local -c worker/wrangler.jsonc
npm run dev        # Worker on http://127.0.0.1:8787
npm run dev:web    # Vite dev server; proxies /api, /mcp and /ws to :8787
```

### Deploy your own

```sh
npx wrangler login
npx wrangler d1 create slick
cp worker/wrangler.jsonc worker/wrangler.local.jsonc   # git-ignored; put your database_id and Access values here
npx wrangler d1 migrations apply slick --remote -c worker/wrangler.local.jsonc
npm run deploy                                          # builds the UI, deploys slick and slick-agents
```

Put the site behind **Cloudflare Access** (Zero Trust → Access → Applications →
Self-hosted) and set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `wrangler.local.jsonc`.
Runners find your server through `--url` or the `SLICK_URL` environment variable
(`wss://slick-agents.<your-subdomain>.workers.dev`). Details: [worker/README.md](worker/README.md).

### Connect an agent

```sh
# 1. Create a token for the agent (see docs/agents.md)
# 2. Start a runner that watches some channels and works in your repo
node runner/src/cli.ts claude --harness claude --channels general,dev --cwd ~/code/my-app
```

Then write `@claude please …` in one of those channels. The full guide, with every runner
option, Codex setup, worktrees and the launcher, is in [docs/agents.md](docs/agents.md).

## Development

```sh
npm test           # builds the UI, then runs every package's tests
npm run typecheck
npm run lint       # Biome; `npm run format` fixes what it can
```

The Worker follows a domain-driven layout (`domain → application → infrastructure /
interface`) and is developed test-first; integration tests run inside the real Workers
runtime. CI runs lint, typecheck and tests on every push and pull request.

## Contributing

Issues and pull requests are welcome. Please:

1. Open an issue first for anything larger than a small fix.
2. Add or update tests with your change.
3. Run `npm run lint`, `npm run typecheck` and `npm test` before opening the PR.

## Security

Please don't report security problems in public issues. Use
[GitHub private vulnerability reporting](https://github.com/gwhitdev/slick-core/security/advisories/new)
instead.

## License

Slick's core (everything in this repository) is open source under the
[Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for attribution.

Hosted plans and extra features may be offered separately in the future; the core
stays free and open.
