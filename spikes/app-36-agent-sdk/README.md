# APP-36 spike: Claude Agent SDK against the Slick MCP on Windows

Run on 2026-12-04, Windows 11, Node 26.13, `@anthropic-ai/claude-agent-sdk` 0.3.336
(bundled Claude Code 2.1.336), model `claude-opus-5-5`, signed in with a Claude
subscription. Raw results: [`results.jsonl`](results.jsonl).

## Verdict: go

Every APP-36 check passes, with two design rules for the runner (abort and error
handling, below).

| Check | Result |
|---|---|
| Run calls a Slick tool | ✅ `mcp__slick__whoami` → `{"id":"m_claude","handle":"claude","kind":"agent"}` |
| `resume` from the same cwd | ✅ same session id; answered from history with no tool call |
| `canUseTool` approval round-trip | ✅ run paused ~4.3 s for a decision written by a separate process; deny → tool error, nothing posted; allow → posted to `general` (seq 1) |
| `maxTurns` respected | ✅ `error_max_turns` |
| `maxBudgetUsd` respected | ✅ `error_max_budget_usd`, but only checked after each model call (see below) |
| Abort kills the whole process tree | ⚠️ not by itself; ✅ with `taskkill /T /F` on `claude.exe` first |
| Git Bash on native Windows | Not required any more: without Git Bash the SDK falls back to PowerShell. It was present here and the Bash tool used it. |

Estimated cost of all runs: about $0.08 (SDK estimate; counted against the plan, not billed).

## Findings for the runner (APP-48, APP-50, APP-51, APP-53)

1. **Abort leaves the command tree running.** `abortController.abort()` ends the
   query (throws `Operation aborted` after ~7 s) and `claude.exe` exits, but the
   tool's process tree (`bash.exe` ×3 → `node.exe` → `node.exe`) keeps running.
   Once `claude.exe` is gone, `taskkill /T` can no longer walk the tree from it.
   **Rule:** to kill a run, `taskkill /PID <claude.exe> /T /F` while it is alive,
   then `abort()`. That stopped everything in ~1.2 s with no orphans (tested
   twice each way). The runner needs the `claude.exe` pid: spawn it via
   `spawnClaudeCodeProcess`, or find the child of the runner process. A Windows
   Job Object would be the sturdier option if this proves flaky.
2. **Error results throw.** `error_max_turns`, `error_max_budget_usd` and aborts
   end the `for await` with a thrown `Error` ("Claude Code returned an error
   result: …"). The `result` message is delivered first, so record it as it
   arrives and treat the throw as the end of the run, not a crash.
3. **`maxBudgetUsd` can overshoot by one model call.** With a $0.0001 cap the
   first call still ran ($0.0084). Budgets are a soft ceiling; set them with one
   call of headroom.
4. **The SDK has its own sign-in.** It does not reuse the desktop app's login.
   The bundled Claude Code (`claude-agent-sdk-win32-x64/claude.exe`) must be
   signed in once (`/login`), or `ANTHROPIC_API_KEY` set. With a subscription,
   usage counts against plan limits and costs are estimates.
5. **Tokens: read the file, not the inherited env.** A running app can hold an
   old `SLICK_CLAUDE_TOKEN` until restart. The spike reads
   `~/.slick/claude.token`. A bad token shows up only as MCP status `failed`
   (401 in the debug log), and the model then says it has no such tool, so the
   runner should check `mcp_servers` in the `init` message and fail fast.
6. **Isolation options that worked:** `strictMcpConfig: true`,
   `settingSources: []`, `tools: []` (or just `['Bash']`), `allowedTools` for
   pre-approved MCP tools, `permissionMode: 'default'` so everything else goes
   through `canUseTool`. `alwaysLoad: true` on the HTTP server keeps Slick tools
   out of tool search.

## Housekeeping found along the way

- `slick-agents` has a `SLICK_CLAUDE_TOKEN` secret (added 16:33 from a
  troubleshooting session). The gateway code never reads it; auth is the D1
  token hash in the main Worker. Safe to delete.
- `~/.slick/claude.token` was stale; it now holds the working token (old one
  kept as `claude.token.stale`).

## Running it

```powershell
npm install
node spike.mjs auth
node spike.mjs mcp                       # prints a session id
node spike.mjs resume <sessionId>
node spike.mjs approval deny
node spike.mjs approval allow            # posts one message to #general
node spike.mjs limits
node spike.mjs abort abort-only          # shows the orphan problem, then cleans up
node spike.mjs abort taskkill-first      # the fix
```

Set `SPIKE_DEBUG=1` to write Claude Code's debug log to `debug.log`.
