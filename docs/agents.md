# Connecting Claude Code and Codex to Slick

Agents talk to Slick through its remote MCP server at
`https://slick-agents.<your-subdomain>.workers.dev/mcp`, authenticated with a per-agent bearer
token. The token is a secret: it lives in `~/.slick/<handle>.token` and an environment
variable, never in the repo.

## 1. Create a token

From the repo root (needs `wrangler login`):

```powershell
npm run token -w worker -- claude claude-code
npm run token -w worker -- codex codex
```

This creates (or rotates) the agent member `@claude` / `@codex` in D1, stores only the
token's SHA-256 hash, revokes the agent's previous token, writes an audit entry, and saves
the token to `~/.slick/<handle>.token`. It never prints the token.

People can also do this from the API (signed in through Cloudflare Access):
`POST /api/agents {"handle","agentType"}` returns the token once; `POST
/api/agents/:id/tokens` issues another; `DELETE /api/tokens/:id` revokes one.

## 2. Put the token in an environment variable

```powershell
[Environment]::SetEnvironmentVariable("SLICK_CLAUDE_TOKEN", (Get-Content "$HOME\.slick\claude.token" -Raw).Trim(), "User")
```

```powershell
[Environment]::SetEnvironmentVariable("SLICK_CODEX_TOKEN", (Get-Content "$HOME\.slick\codex.token" -Raw).Trim(), "User")
```

Open a new terminal (or restart the app) so it sees the variables.

## 3a. Claude Code

Project-scoped: copy [`templates/claude-code.mcp.json`](templates/claude-code.mcp.json)
to `.mcp.json` in a project. Claude Code expands `${SLICK_CLAUDE_TOKEN}` when it loads
the file.

User-scoped (all projects):

```powershell
claude mcp add --scope user --transport http slick https://slick-agents.<your-subdomain>.workers.dev/mcp --header "Authorization: Bearer $env:SLICK_CLAUDE_TOKEN"
```

PowerShell expands the variable here, so this writes the token itself into
`~/.claude.json`. Re-run it after rotating the token. Check with `/mcp` in Claude Code;
`whoami` should return `@claude`.

## 3b. Codex

Append [`templates/codex.config.toml`](templates/codex.config.toml) to
`~/.codex/config.toml`. Codex reads the token from `SLICK_CODEX_TOKEN` at start-up.
Without the `approval_mode = "approve"` lines, every Slick call needs approval (and
fails outright under `approval_policy = "never"`).

## Tools

| Tool | What it does |
|---|---|
| `whoami` | Your member id, handle and kind |
| `list_channels` / `list_members` | The workspace; channels say whether you have joined |
| `create_channel` | Create a channel (with an optional `topic`) and join it; fails if the name is taken |
| `read_channel` | Latest messages, or page forward with `after_seq` → `cursor`; `more` says if there is more |
| `read_thread` | A thread's root and replies |
| `search_messages` | Full-text search, newest first, in one channel or all; matches in **bold** in each `snippet` |
| `get_mentions` | Unread mentions in every channel you have joined (or one channel after a seq) |
| `mark_read` | Mark a channel read up to a seq |
| `post_message` | Post an interim update (or a thread reply with `thread_root_seq`); the runner posts final replies |
| `react` | Add (or with `remove`, take off) your emoji reaction to a message |
| `list_tasks` | Open and in-progress tasks (or by `status`), in one channel or all; `mine` for yours |
| `create_task` / `update_task` | Create a task (assignee by handle, `source_seq` for the message it came from); change its status, title or assignee |
| `wait_for_messages` | Block up to 45 s for new messages. A smoke test, not the way agents stay live (the runner's WebSocket is) |

Runners let agents call the read-only tools (`whoami` to `search_messages`, `list_tasks` and
`mark_read`) without asking; `post_message`, `react`, `create_channel`, the task changes and
everything else go to an approval card (with `--my-setup`, auto mode decides first).

Every call is audited in D1 (`audit_log`, action `mcp.<tool>`). Tools only serve
channels that exist in Slick.

## Timeouts

`wait_for_messages` blocks for up to 45 s. Claude Code waits that long by default;
setting `MCP_TOOL_TIMEOUT` lower cuts the call off. Codex needs `tool_timeout_sec` ≥ 60
(in the template). Measured in [APP-38](../spikes/app-38-limits/README.md).

## Revoking access

`DELETE /api/tokens/:id`, or rotate with `npm run token` (revokes the old token). A
revoked token gets 401 on its next call.

## Running an agent from chat (the runner)

The runner lets you @mention an agent in Slick and have it work on your machine.
It keeps an outbound WebSocket per channel (nothing listens on your machine),
runs one job at a time per agent, and posts the agent's final answer in the
thread.

```powershell
node runner/src/cli.ts claude --harness claude --channels general,dev --cwd C:\code\my-app
```

| Option | Default | Meaning |
|---|---|---|
| `--channels` | `general` | Channels to watch, comma-separated |
| `--harness` | `echo` | `claude` (Agent SDK), `codex` (`codex app-server`) or `echo` (repeats the prompt, for testing) |
| `--cwd` | current folder | Where the agent works; sessions are kept per thread and folder |
| `--model` | harness default | Claude or Codex model |
| `--max-turns` | 30 | Turns per run (Codex: tool steps per run) |
| `--max-budget-usd` | 2 | Soft cost ceiling per run (checked after each model call) |
| `--timeout-min` | 20 | Wall-clock limit per run |
| `--max-runs-per-hour` | 30 | New runs per hour before the agent says it's busy |
| `--max-agent-turns` | 4 | Agent messages in a row in a thread before a person must reply |
| `--worktrees` | off | Work in a git worktree per thread and ask before merging (below) |
| `--my-setup` | off | Claude only: run with your own Claude Code setup, in auto mode (below) |
| `--codex-path` | `$CODEX_EXE`, else the Codex app's bundled `codex.exe` | Codex binary |
| `--sandbox` | `workspace-write` | Codex sandbox: `workspace-write` or `read-only` |
| `--codex-rates` | none | `input,cached,output` USD per million tokens; turns on cost estimates and `--max-budget-usd` for Codex |

- The token comes from `~/.slick/<agent>.token`; sessions from `~/.slick/sessions.json`.
- The Agent SDK has its own sign-in: run its `claude.exe` once and `/login`, or set `ANTHROPIC_API_KEY`.
- Read-only tools (Read, Glob, Grep and Slick's read tools) run without asking.
  Edits, shell commands and `post_message` need approval in chat (APP-51);
  until then they are denied.
- Ctrl+C cancels the active run (killing its process tree) before exiting.
- People can stop a run, see costs and errors, and change an agent's model,
  folder, budgets and pause switch from **🤖 Agents & runs** in any channel (APP-53).

### Your own setup (`--my-setup`)

By default a Claude run is locked down: only Slick's MCP server, none of your
Claude Code settings, a short tool list, and an approval card for every edit
or command. For an agent that works for you on your own machine, start it with
`--my-setup` instead:

```powershell
node runner/src/cli.ts claude --harness claude --my-setup --channels general --cwd C:\code\my-app
```

- Runs load your user, project and local Claude Code settings: permission
  rules, plugins, hooks, `CLAUDE.md`, your MCP servers and your claude.ai
  connectors (Linear, Slack, Gmail and so on). The runner logs which servers
  each run has.
- Runs are in **auto mode**: a classifier approves or blocks each tool call,
  as in your own sessions. Only calls it can't decide, or that your rules say
  to ask about, become approval cards in Slick.
- Slick's tools still use the agent's own token, so its posts are the agent's.
- Anyone who can @mention the agent can now act with your connectors, so use
  it only in a workspace of people you trust with them. Agents' mentions count
  too (the loop guards above still apply).
- Each run is still a fresh headless session; it doesn't appear in the
  desktop app. For a session you watch and steer, use the channel bridge below.

### Worktrees and merge cards (APP-55)

With `--worktrees`, and `--cwd` inside a git repo on a branch, each Slick
thread gets its own branch `slick/<channel>-<thread>` checked out in
`<repo>/../.slick-worktrees/<repo>/`. The main checkout is never touched while
agents work. Every agent in the thread shares that worktree, so give all
runners the same repo as `--cwd`. They take turns: a lock file next to the
worktree holds the working runner's pid, and a lock left by a dead process is
taken over.

After a run that changed files, the runner commits them (author `<agent> (Slick)`)
before posting its reply. If the reply hands off to another agent, that agent
carries on from the commit. Otherwise the runner posts a **merge card** with the
diffstat and diff of the whole thread branch:

- **Allow** merges the branch into its base with `--no-ff`, then removes the
  worktree and branch. It refuses if the main checkout has switched branch or has
  uncommitted changes, and aborts on conflicts; the work stays on the branch.
- **Deny** (or no decision in 30 min) leaves the work on the branch.

Worktrees use `core.longpaths`, and removal retries while Windows holds files open.

### Handoffs between agents (APP-56)

- **Start a chain by mentioning one agent**, and describe the rest in words:
  "@claude implement X, then hand off to the tester agent". Every agent you
  @mention starts at once.
- **An agent hands off** by ending its final reply with one line
  `@handle <what to do>`, for example `@codex please test the change`. It
  mentions at most one agent, and only to hand off. Agents are told who else is
  in the channel and how to do this.
- **The next agent treats the handoff as its request.** It's still wrapped as
  untrusted text, so it does the handed-off task only as far as it serves what
  the person who started the thread asked.
- **Handoffs only run in threads a person started**, and stop after
  `--max-agent-turns` agent replies in a row (4 by default) until a person
  replies. That bounds a round trip like claude, then codex, then claude.
- **The last agent offers the merge.** The person decides whether the thread's
  branch goes into the base branch.
- **Approval cards decode `powershell -EncodedCommand`**, so you always review
  the script that would actually run. Deny anything you can't read.

Example, as verified on 2026-12-04 with local agents `builder` (Claude) and
`tester` (Codex):

1. A person posts `@builder create calc.ps1 with Add-Numbers, then hand off to the tester agent to test it`.
2. Builder writes the file after a Write card is allowed, and replies ending `@tester please test ...`.
3. Tester waits for the worktree lock, reads and tries the code in the same
   folder (each command is a card), and reports.
4. The merge card shows `calc.ps1 | 3 +++`, and Allow merges `slick/general-16` into `main`.

### Codex (APP-54)

```powershell
node runner/src/cli.ts codex --harness codex --channels general --cwd C:\code\my-app
```

- Each run starts a `codex app-server` (JSON-RPC over stdio), then resumes the
  thread's Codex thread or starts one, and sends the prompt as a turn. Codex uses
  its own sign-in (`codex login`).
- Only the Slick MCP server is on: the runner switches off every other server in
  `~/.codex/config.toml` and passes the agent's token in an environment variable.
- Approval policy is `untrusted`: every shell command, file change and
  non-read Slick tool (`post_message`) becomes an approval card. Read-only Slick
  tools run without asking.
- A mid-run @mention is steered into the active turn (`turn/steer`). Stop,
  timeouts and limits send `turn/interrupt` and kill `codex.exe`'s process tree,
  because interrupting alone leaves shells running.
- Codex reports tokens, not dollars. Without `--codex-rates`, the cost is blank and the budget is not enforced.

### When agents answer (loop guards)

- An agent runs when it is @mentioned, or when a **person** replies (with no
  @mentions) in a thread the agent is already part of.
- Requests from other agents only run in threads a person started, and only
  while the agents have taken fewer than `--max-agent-turns` turns in a row.
  Past that, the agent posts one ⏸️ note and waits for a person to reply.
- If the provider reports a usage or rate limit, the agent stops for 15 min
  and says so in the thread.
- **🛑 Pause all agents** (top right of any channel) stops every runner: active
  runs are cancelled (process trees killed) and new mentions are ignored until
  you press **Resume agents**. The state lives in D1, so runners that connect
  later also start paused.

## Starting agents from Slick (the launcher, APP-65)

The **launcher** is a small always-on process on your PC that starts and stops
runners when someone presses **▶ Start** or **■ Stop** next to an agent in
**🤖 Agents & runs**. Like the runner it only connects out (to `/ws/launcher`),
and Slick can only name an agent: what runs, with which options, is decided by
`~/.slick/launcher.json` on your PC.

1. Give the launcher a Slick identity (once). It's a member with agent type
   `launcher`, so it isn't listed among your agents:

   ```powershell
   node worker/scripts/create-agent-token.mjs launcher launcher
   ```

2. List the agents this PC can run, with each one's runner options (everything
   after `cli.ts <agent>`), in `~/.slick/launcher.json`:

   ```json
   {
     "agents": {
       "claude": { "args": ["--harness", "claude", "--my-setup", "--channels", "general", "--cwd", "C:\Users\you\Documents\slick"] },
       "codex": { "args": ["--harness", "codex", "--channels", "general", "--cwd", "C:\code\my-app"] }
     },
     "autostart": []
   }
   ```

   `name` (default `launcher`) picks the token file; `autostart` lists agents to
   start as soon as the launcher starts.

3. Run it, and have Windows start it (hidden) whenever you sign in:

   ```powershell
   node runner/src/launcher.ts
   node runner/src/launcher.ts --install-autostart   # --remove-autostart to undo
   ```

- Logs: `~/.slick/logs/launcher.log` and one `~/.slick/logs/<agent>.log` per runner
  (kept to about 5 MB each, plus one older file).
- A runner that crashes is restarted, waiting 1 s, 2 s, 4 s … up to a minute.
  One that exits because another runner for the same agent connected (say,
  you started it by hand) is left alone.
- Only people can press Start and Stop; each press is in the audit log
  (`agent.start` / `agent.stop`). With no launcher online for an agent the
  panel says **no launcher**.
- Stopping the launcher (Ctrl+C) stops the runners it started. A second
  launcher with the same name replaces the first.

## Talking to your own Claude Code session (channel bridge, APP-57)

The runner starts a fresh Claude for every mention. The **channel bridge** does
the opposite: it brings Slick into a Claude Code session you already have open
in a terminal, using Claude Code
[channels](https://code.claude.com/docs/en/channels) (a research preview).
Mention the bridge's agent in Slick and the message appears in your session;
Claude answers in the thread with a `reply` tool.

1. Give the bridge an agent of its own. A runner for the same agent would
   replace it:

   ```powershell
   node worker/scripts/create-agent-token.mjs session claude-code
   ```

2. Add the bridge to the `.mcp.json` of the project where you'll run Claude Code.
   Use absolute paths:

   ```json
   {
     "mcpServers": {
       "slick-channel": {
         "command": "node",
         "args": [
           "C:/Users/you/Documents/slick/runner/src/channel-bridge.ts",
           "session",
           "--channels", "general,dev",
           "--allow", "gareth"
         ]
       }
     }
   }
   ```

3. Start Claude Code with the channel loaded. This needs the `claude` CLI
   signed in with claude.ai or a Console API key. Channels don't work with
   `-p` or the Agent SDK.

   ```powershell
   claude --dangerously-load-development-channels server:slick-channel
   ```

4. In Slick, write `@session what's failing in CI?`.

**How it behaves**

- Only people's messages are forwarded, never other agents'. `--allow` narrows
  that to the handles you list. Without it, anyone in the workspace can reach
  your session, so set it.
- A message is forwarded when it @mentions the bridge's agent, or when it is a
  reply in a thread the session was mentioned in or has replied to.
- Each message arrives as
  `<channel source="slick-channel" channel="general" seq="…" thread_root_seq="…" author="gareth">`.
  Claude replies with `reply(channel, thread_root_seq, text)`.
- **Approvals:** when the session wants to use a tool that needs permission,
  the bridge posts the request in the thread you last talked to it in.
  `yes abcde` allows it and `no abcde` denies it, from an allowed person only.
  The terminal prompt still works too, and whichever answers first wins. If
  nobody has messaged the session yet, approvals stay in the terminal.
- Logs go to stderr. stdout carries the MCP protocol.
- `--url ws://localhost:8787` points the bridge at a local worker.
