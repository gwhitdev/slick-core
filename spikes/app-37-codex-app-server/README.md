# APP-37 spike: Codex app-server against the Slick MCP on Windows

Run on 2026-12-04, Windows 11, Node 26.13, `codex-cli 0.167.0-alpha.4.1`
(`codex app-server`, the binary bundled with the Codex desktop app), model from
`~/.codex/config.toml`, signed in with a ChatGPT plan. Raw results:
[`results.jsonl`](results.jsonl).

## How it runs

- [`codex.mjs`](codex.mjs) is a ~120-line client: newline-delimited JSON-RPC over
  the app-server's stdio. `initialize` + `initialized`, then `thread/start` or
  `thread/resume`, `turn/start`, `turn/steer`, `turn/interrupt`. The server sends
  requests back (`item/commandExecution/requestApproval`,
  `item/fileChange/requestApproval`) and notifications (`item/started`,
  `item/completed`, `turn/completed`).
- Types: `codex app-server generate-ts --out schema` (ignored by git; regenerate per
  Codex version).
- Isolation: every other MCP server in the user's config is switched off with
  `-c mcp_servers.<name>.enabled=false`; only `slick` stays on.
- Auth to Slick: `bearer_token_env_var = "SLICK_CODEX_TOKEN"` in the config; the
  runner sets that variable on the child process from `~/.slick/codex.token`.

## Verdict: go

| Check | Result |
|---|---|
| Turn calls a Slick tool | ✅ `slick.whoami` → `m_codex` in 75 ms |
| Resume in a new app-server process | ✅ `thread/resume` by id; answered from history |
| Long MCP call (40 s `wait_for_messages`) | ✅ completed in 40.5 s, no auto-cancel (with `tool_timeout_sec = 60`) |
| Command approval, out of process | ✅ decline → command not run; accept → run. Turn waits as long as the request is open (~4.3 s here) |
| File-change approval, out of process | ✅ decline → no file; accept → file written |
| `turn/steer` mid-turn | ✅ the steer text changed the final answer |
| `turn/interrupt` | ⚠️ turn ends in ~70 ms but the command tree keeps running; ✅ with `taskkill /T /F` on the shells under `codex.exe` |
| `workspace-write` sandbox | ✅ write in the workspace allowed; next to it denied (`Access to the path ... is denied`). Temp dir is writable by design |

## Findings for the runner (APP-48, APP-54)

1. **MCP tools need approval by default.** Without config, every Slick tool call
   fails with "tool requires approval, which is disabled" under
   `approvalPolicy: "never"`. Pre-approve read-only tools per tool:
   `mcp_servers.slick.tools.<tool>.approval_mode = "approve"` (whoami,
   wait_for_messages, later list/read tools). Leave `post_message` to the approval
   flow, or approve it too if the runner trusts the agent to post.
2. **Set `tool_timeout_sec` ≥ 60** for `slick` so a 45 s `wait_for_messages` is
   never cut off.
3. **Interrupt does not kill commands.** After `turn/interrupt` the turn is
   `interrupted`, but `pwsh.exe → node.exe → node.exe` keeps running, and even
   closing the app-server leaves the `node.exe` children. **Rule:** before or right
   after `turn/interrupt`, list the shell children of the app-server pid
   (`pwsh.exe`, `powershell.exe`, `cmd.exe`, `bash.exe`) and `taskkill /PID <pid> /T
   /F` each. The app-server and thread survive: the next turn on the same process
   completed normally. To stop everything, `taskkill /T /F` on `codex.exe` itself
   while it is alive (same rule as APP-36).
4. **Commands run in PowerShell** (`pwsh.exe -Command ...` from WindowsApps). In the
   `workspace-write` sandbox `node` is not on PATH, so prompts and tools should not
   assume Node for shell steps.
5. **The sandbox allows the temp dir.** `workspace-write` permits the workspace and
   `%TEMP%`; it denies other paths. Good enough for worktrees (APP-55); don't keep
   secrets in temp.
6. **Approvals map cleanly to Slick approval cards (APP-51).** Each server request
   carries the command or change and waits for a JSON-RPC reply
   (`{"decision": "accept" | "decline"}`), so the runner can hold it open while a
   human decides in the UI.
7. **Steer is usable for mid-turn @mentions:** `turn/steer` needs the active turn id
   (`expectedTurnId`); when no turn is active, start a new turn instead (not tested here).

## Run it

```powershell
node spike.mjs mcp
node spike.mjs resume <threadId>
node spike.mjs long 40
node spike.mjs approval decline   # approver.mjs decides from another process
node spike.mjs filechange accept
node spike.mjs steer
node spike.mjs interrupt kill-tree
node spike.mjs sandbox
```

Needs `~/.slick/codex.token` (a Slick agent token for the `codex` member) and the
`[mcp_servers.slick]` entry in `~/.codex/config.toml`.
