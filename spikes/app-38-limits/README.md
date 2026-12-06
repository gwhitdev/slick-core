# APP-38: timeouts, kill semantics, Worker usage — go/no-go

Run on 2026-12-04 against the deployed Workers (`slick`, `slick-agents`), Windows 11,
Node 26.13, Claude Agent SDK 0.3.336 (Claude Code 2.1.336), codex-cli
0.167.0-alpha.4.1. Builds on the APP-36, APP-37 and APP-63 spikes.

## Decision: go

The Cloudflare free plan, the remote MCP endpoint and both agent harnesses hold up on
native Windows. P3/P4 go ahead with the runner design below.

## 1. MCP tool timeouts against the remote endpoint

`wait_for_messages` on a quiet channel, called by the agent through the gateway
(`slick-agents.<your-subdomain>.workers.dev/mcp`):

| Harness | Setting | Call | Result |
|---|---|---|---|
| Claude (Agent SDK) | default | 45 s | ✅ completed in 45.5 s, `timed_out: true` |
| Claude (Agent SDK) | `MCP_TOOL_TIMEOUT=10000` | 30 s | cut off at 10.0 s: *tool "wait_for_messages" timed out after 10s* (tool error, run continues) |
| Codex app-server | `tool_timeout_sec = 60` | 45 s | ✅ completed in 45.4 s |
| Codex app-server | `tool_timeout_sec = 10` | 30 s | cut off at 10.0 s, item `failed`, turn continues |
| Codex app-server | `tool_timeout_sec = 60` | 40 s | ✅ (APP-37) |

Both enforce their own setting and nothing else cuts a 45 s call short (no idle
timeout in Claude Code, the gateway or the Worker). **Rule:** the runner sets
`MCP_TOOL_TIMEOUT` ≥ 60000 for Claude and `tool_timeout_sec` ≥ 60 for Codex, and the
server keeps the 45 s cap on `wait_for_messages`.

Raw rows: `long*` in [`../app-36-agent-sdk/results.jsonl`](../app-36-agent-sdk/results.jsonl)
and [`../app-37-codex-app-server/results.jsonl`](../app-37-codex-app-server/results.jsonl).

## 2. Kill semantics (no orphans)

| Harness | Stop method | Orphans |
|---|---|---|
| Claude | `abortController.abort()` alone | ❌ Bash tree keeps running |
| Claude | `taskkill /PID <claude.exe> /T /F`, then abort | ✅ none, ~1.2 s |
| Codex | `turn/interrupt` alone | ❌ `pwsh → node → node` keeps running |
| Codex | `turn/interrupt` + `taskkill /T /F` on each shell child of `codex.exe` | ✅ none; app-server and thread survive |
| Codex | close app-server stdin | ❌ grandchildren survive |

**Rule:** the runner always kills by process tree while the parent is alive
(`taskkill /PID <pid> /T /F`), never relies on the harness's abort alone. For Codex,
stop a turn by interrupting and killing the shells under `codex.exe`; stop the whole
agent by killing `codex.exe`'s tree.

## 3. Worker CPU and request usage

[`probe.mjs`](probe.mjs) runs `wrangler tail --format json` on both Workers while
it drives: MCP `initialize`, `tools/list`, 5× `whoami`, 5× `post_message`, one 10 s
`wait_for_messages`, then one WebSocket with 10 posts. Two runs
([`results.jsonl`](results.jsonl)):

| Worker / entrypoint | Requests | CPU ms (median / max) | Wall ms (median / max) |
|---|---|---|---|
| `slick` POST /mcp | 12 | 3–5 / **6–8** | 24–26 / 10 030 |
| `slick` DO RPC (post, wait) | 6 | 0 / 1 | 16–30 / 10 009 |
| `slick` DO WebSocket message | 7 | 0 / 0 | 7–9 / 10 |
| `slick` GET /ws upgrade | 1 | 2–3 | 32–36 |
| `slick-agents` (gateway) POST /mcp | 12 | 0 / 0 | 24–26 / 39 |
| `slick-agents` GET /ws upgrade | 1 | 0–1 | 41–47 |

Client side: MCP calls 52–127 ms (first `initialize` 227 ms, cold), WebSocket post →
`posted` ack 24–32 ms.

- **Waiting costs no CPU, but it costs DO duration.** A 10 s (or 45 s) wait uses
  ≤ 1 ms CPU, and the Worker has no wall-time limit. But the channel DO stays active
  while a waiter is pending, and DO duration is metered (free plan: 13 000 GB-s/day,
  at 128 MB ≈ 28 hours of active DO a day). One agent long-polling non-stop uses
  most of that. Hibernated WebSockets don't count while idle, which is another reason
  liveness goes over the WebSocket (below). Check the free-plan figures on the
  Cloudflare pricing page before relying on them.
- **The DO is cheap:** ≤ 1 ms CPU per RPC or WebSocket message, well inside the
  free-plan DO limits.
- **Watch item: `/mcp` CPU is 6–8 ms against the free plan's 10 ms per request.**
  The cost is building a fresh `McpServer` (and its zod schemas) per request in
  stateless mode, plus D1 token lookup. APP-45 adds five tools, which will push this
  up. Mitigation for APP-45: build tool schemas once at module scope, keep tool
  handlers thin, and re-run `probe.mjs` after adding tools. If it crosses ~9 ms,
  cache the member lookup per isolate or move to the Workers Paid plan ($5/month).
- **Requests per day:** an agent that long-polls continuously makes ~80 calls an
  hour × 3 requests (gateway, Worker, DO) ≈ 5 800/day. The free plan's 100 000
  requests/day would cover roughly 15 such agents, but DO duration (above) runs out
  first. The WebSocket runner design (APP-63) avoids polling entirely, so real use
  is far lower.

## 4. Runner approach for P3/P4

- **One runner process on the PC**, outbound only: one WebSocket per channel to
  `slick-agents` (APP-63: auth, resume from `lastSeq`, reconnect with backoff; DO
  hibernates while idle).
- **Claude (APP-50):** Agent SDK `query()` per run with `resume` for continuity,
  `strictMcpConfig`, `settingSources: []`, explicit `allowedTools`, `canUseTool` →
  Slick approval cards, `maxTurns` + `maxBudgetUsd` guards, `MCP_TOOL_TIMEOUT=60000`.
  Treat thrown errors as run results. Kill by tree.
- **Codex (APP-54):** one long-lived `codex app-server` per agent, `thread/resume`
  for continuity, approvals via `requestApproval` server requests → approval cards,
  `turn/steer` for mentions that arrive mid-turn, pre-approved read-only Slick
  tools, `tool_timeout_sec = 60`, `workspace-write` sandbox on a worktree. Interrupt
  + kill shells by tree.
- **Liveness is the WebSocket, not `wait_for_messages`.** The tool stays as a
  smoke test and a fallback for agents run outside the runner.
- **Both run on native Windows** with PowerShell as the shell; nothing needs WSL or
  Git Bash.

## Run it

```powershell
node probe.mjs
```

Needs `~/.slick/codex.token` and a logged-in `wrangler` (run from `worker/`).

## Re-run after APP-45 (9 MCP tools, audit on every call)

Three runs of `probe.mjs` on 2026-12-04 (`results.jsonl`, `mcpCpuInOrder`): `/mcp` CPU
per request was 2–6 ms typically, with spikes of 10–33 ms on some calls. Every request
still returned `ok`. Building the MCP server is not the cost (≈0.02 ms warm in a Node
benchmark); the bundle is 1.34 MB (zod 835 KB, pulled in by the MCP SDK, and the MCP
server 557 KB), so the spikes look like cold isolates compiling code and GC. Tracked as
a follow-up: if Worker errors with *Exceeded CPU Limit* (1102) show up, move to Workers
Paid ($5/month, 30 s CPU) or slim the MCP stack.

## Re-run after APP-64 (hand-written /mcp, 14 tools)

`/mcp` is now a small stateless JSON-RPC handler with plain JSON Schemas. The MCP SDK,
the `agents` handler and zod are gone, and the Worker bundle is 163 KiB (42 KiB gzip)
instead of 1.34 MB. Three runs of `probe.mjs` on 2026-12-05: `/mcp` CPU per request was
1–5 ms (36 calls), with no spikes. That is well inside the free plan's 10 ms. Claude
Code (Agent SDK), Codex app-server and the official MCP client all connect and list
the 14 tools.
