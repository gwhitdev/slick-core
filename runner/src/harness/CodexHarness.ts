import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { killProcessTree } from "./ClaudeHarness.ts";
import { CodexRpc } from "./CodexRpc.ts";
import type { ApprovalDecision, Harness, HarnessRequest, HarnessResult } from "./Harness.ts";

/** Slick tools Codex may call without asking. Everything else goes to an approval card. */
export const CODEX_READ_TOOLS = [
  "whoami",
  "list_channels",
  "list_members",
  "read_channel",
  "read_thread",
  "search_messages",
  "list_tasks",
  "get_mentions",
  "mark_read",
];

/** USD per million tokens, for estimating a run's cost from Codex's token counts. */
export interface CodexRates {
  input: number;
  cachedInput: number;
  output: number;
}

export interface CodexHarnessOptions {
  mcpUrl: string;
  slickToken: string;
  /** codex.exe (or `codex`). Defaults to $CODEX_EXE, then the Codex desktop app's bundled binary. */
  codexPath?: string;
  model?: string;
  /** Tool steps (commands, file changes, MCP calls) before the run is stopped. */
  maxTurns?: number;
  /** Enforced only when `rates` is set: Codex reports tokens, not dollars. */
  maxBudgetUsd?: number;
  rates?: CodexRates;
  timeoutMs?: number;
  sandbox?: "read-only" | "workspace-write";
  /** Other MCP servers in ~/.codex/config.toml are switched off for runs. */
  codexConfigPath?: string;
  progressIntervalMs?: number;
  log?: (line: string) => void;
  spawn?: typeof nodeSpawn;
  killTree?: (pid: number) => void;
}

const TOKEN_ENV = "SLICK_AGENT_TOKEN";

/** Finds the newest codex.exe bundled with the Codex desktop app, if any. */
export function findCodex(): string {
  if (process.env.CODEX_EXE) return process.env.CODEX_EXE;
  const bin = join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "OpenAI", "Codex", "bin");
  if (existsSync(bin)) {
    const found = readdirSync(bin)
      .map((d) => join(bin, d, "codex.exe"))
      .filter((p) => existsSync(p))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    if (found[0]) return found[0];
  }
  return "codex";
}

/** `-c` overrides that leave Slick as the only MCP server, authenticated as this agent. */
export function codexConfigArgs(mcpUrl: string, configToml: string): string[] {
  const others = [...configToml.matchAll(/^\[mcp_servers\.([A-Za-z0-9_-]+)\]\s*$/gm)]
    .map((m) => m[1] as string)
    .filter((n) => n !== "slick");
  const sets = [
    ...others.map((n) => `mcp_servers.${n}.enabled=false`),
    `mcp_servers.slick.url=${JSON.stringify(mcpUrl)}`,
    `mcp_servers.slick.bearer_token_env_var="${TOKEN_ENV}"`,
    "mcp_servers.slick.enabled=true",
    "mcp_servers.slick.tool_timeout_sec=60",
    ...CODEX_READ_TOOLS.map((t) => `mcp_servers.slick.tools.${t}.approval_mode="approve"`),
  ];
  return sets.flatMap((s) => ["-c", s]);
}

/** Codex wraps commands as `"…\pwsh.exe" -Command '…'`; the approval card shows the inner command. */
export function innerCommand(command: string): string {
  const m = /^"?[^"]*?(?:pwsh|powershell)(?:\.exe)?"?\s+-Command\s+'([\s\S]*)'$/i.exec(command.trim());
  return m ? (m[1] as string).replace(/''/g, "'") : command;
}

const text = (t: string) => [{ type: "text", text: t, text_elements: [] }];

interface Item {
  type: string;
  id: string;
  text?: string;
  command?: string;
  cwd?: string;
  server?: string;
  tool?: string;
  arguments?: unknown;
  changes?: { path: string; kind: unknown; diff: string }[];
}

interface Usage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

/** Runs OpenAI Codex through `codex app-server` (APP-54). One app-server process per run. */
export class CodexHarness implements Harness {
  readonly name = "codex";
  readonly #opts: CodexHarnessOptions & {
    maxTurns: number;
    maxBudgetUsd: number;
    timeoutMs: number;
    sandbox: "read-only" | "workspace-write";
    progressIntervalMs: number;
    log: (line: string) => void;
    spawn: typeof nodeSpawn;
    killTree: (pid: number) => void;
  };
  readonly #active = new Map<string, { rpc: CodexRpc; threadId: string; turnId: string | null }>();

  constructor(opts: CodexHarnessOptions) {
    this.#opts = {
      maxTurns: 60,
      maxBudgetUsd: 2,
      timeoutMs: 20 * 60_000,
      sandbox: "workspace-write",
      progressIntervalMs: 3_000,
      log: () => {},
      spawn: nodeSpawn,
      killTree: killProcessTree,
      ...opts,
    };
  }

  steer(runId: string, message: string): boolean {
    const a = this.#active.get(runId);
    if (!a?.turnId) return false;
    a.rpc
      .request("turn/steer", { threadId: a.threadId, expectedTurnId: a.turnId, input: text(message) })
      .catch((err: Error) => this.#opts.log(`[codex] steer failed: ${err.message}`));
    return true;
  }

  async run(req: HarnessRequest): Promise<HarnessResult> {
    const s = req.settings ?? {};
    const o = { ...this.#opts, ...Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined)) };
    let configToml = "";
    try {
      configToml = readFileSync(o.codexConfigPath ?? join(homedir(), ".codex", "config.toml"), "utf8");
    } catch {
      // No user config: nothing to switch off.
    }
    const env: Record<string, string | undefined> = { ...process.env, [TOKEN_ENV]: o.slickToken };
    const child: ChildProcess = o.spawn(
      o.codexPath ?? findCodex(),
      ["app-server", ...codexConfigArgs(o.mcpUrl, configToml)],
      { cwd: req.cwd, env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    const pid = child.pid;
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr = (stderr + String(d)).slice(-2000);
    });
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", (err) => {
        stderr += String(err.message);
        resolve();
      });
    });

    let lastProgress = 0;
    const progress = (detail: string, force = false) => {
      const now = Date.now();
      if (!force && now - lastProgress < o.progressIntervalMs) return;
      lastProgress = now;
      req.onProgress(detail);
    };

    const items = new Map<string, Item>();
    const ask = async (tool: string, input: Record<string, unknown>): Promise<ApprovalDecision> => {
      if (!req.approve) return { allow: false, message: "approvals aren't available here" };
      progress(`waiting for approval: ${tool}`, true);
      return req.approve({ runId: req.runId, tool, input, signal: req.signal });
    };
    const onRequest = async (method: string, raw: unknown): Promise<unknown> => {
      const p = (raw ?? {}) as Record<string, unknown>;
      switch (method) {
        case "item/commandExecution/requestApproval": {
          const full = String(p.command ?? "");
          const inner = innerCommand(full);
          const d = await ask("PowerShell", {
            command: inner,
            ...(inner !== full ? { invocation: full } : {}),
            cwd: p.cwd ?? req.cwd,
            ...(p.reason ? { reason: p.reason } : {}),
          });
          return { decision: d.allow ? "accept" : "decline" };
        }
        case "item/fileChange/requestApproval": {
          const changes = items.get(String(p.itemId))?.changes ?? [];
          const d = await ask("ApplyPatch", {
            files: changes.map((c) => c.path),
            ...(p.reason ? { reason: p.reason } : {}),
            ...(p.grantRoot ? { grantRoot: p.grantRoot } : {}),
            diff: changes.map((c) => c.diff).join("\n"),
          });
          return { decision: d.allow ? "accept" : "decline" };
        }
        case "mcpServer/elicitation/request": {
          // Codex asks this way before an MCP tool that isn't pre-approved (e.g. post_message).
          const pendingCall = [...items.values()].reverse().find((i) => i.type === "mcpToolCall");
          const tool = pendingCall ? `mcp__${pendingCall.server}__${pendingCall.tool}` : `mcp__${p.serverName}`;
          const args = (pendingCall?.arguments ?? {}) as Record<string, unknown>;
          const d = await ask(tool, { ...args, message: p.message ?? "" });
          return { action: d.allow ? "accept" : "decline", content: d.allow ? {} : null, _meta: null };
        }
        case "item/permissions/requestApproval":
        case "item/tool/requestUserInput":
          // Extra sandbox permissions and free-form questions aren't offered to agents.
          return undefined;
        default:
          return undefined;
      }
    };

    const rpc = new CodexRpc(child as unknown as { stdin: Writable; stdout: Readable }, onRequest, o.log);
    let threadId = req.sessionId;
    let reply: string | null = null;
    let steps = 0;
    let costUsd: number | null = null;
    let stopReason: string | null = null;
    let finish: (v: { status: string; error: string | null }) => void = () => {};
    const turnDone = new Promise<{ status: string; error: string | null }>((r) => {
      finish = r;
    });

    const stop = (why: string) => {
      if (stopReason) return;
      stopReason = why;
      const a = this.#active.get(req.runId);
      if (a?.turnId) a.rpc.request("turn/interrupt", { threadId: a.threadId, turnId: a.turnId }).catch(() => {});
      // Interrupt leaves shells running (APP-37): kill the whole tree while codex.exe is alive.
      if (pid !== undefined) o.killTree(pid);
      finish({ status: "interrupted", error: why });
    };
    const onCancel = () => stop("cancelled");
    if (req.signal.aborted) onCancel();
    req.signal.addEventListener("abort", onCancel);
    const timer = setTimeout(() => stop(`timed out after ${Math.round(o.timeoutMs / 1000)} s`), o.timeoutMs);

    rpc.onNotification((m) => {
      const p = (m.params ?? {}) as Record<string, unknown>;
      if (m.method === "item/started" || m.method === "item/completed") {
        const item = p.item as Item;
        items.set(item.id, item);
        if (m.method === "item/started") {
          if (item.type === "commandExecution") progress(`running ${item.command?.slice(0, 80)}`);
          else if (item.type === "mcpToolCall") progress(`using ${item.server}.${item.tool}`);
          else if (item.type === "fileChange") progress(`editing ${item.changes?.map((c) => c.path).join(", ")}`);
        } else if (item.type === "agentMessage" && item.text) reply = item.text;
        else if (["commandExecution", "mcpToolCall", "fileChange"].includes(item.type) && ++steps >= o.maxTurns) {
          stop(`stopped after ${steps} tool steps (max ${o.maxTurns})`);
        }
      } else if (m.method === "thread/tokenUsage/updated" && o.rates) {
        const total = (p.tokenUsage as { total: Usage }).total;
        const r = o.rates;
        costUsd =
          ((total.inputTokens - total.cachedInputTokens) * r.input +
            total.cachedInputTokens * r.cachedInput +
            total.outputTokens * r.output) /
          1e6;
        if (costUsd > o.maxBudgetUsd) stop(`budget of $${o.maxBudgetUsd} reached`);
      } else if (m.method === "turn/completed") {
        const turn = p.turn as { status: string; error: { message: string } | null };
        finish({ status: turn.status, error: turn.error?.message ?? null });
      } else if (m.method === "rpc/closed" && !stopReason) {
        finish({ status: "failed", error: `Codex app-server exited${stderr ? `: ${stderr.trim()}` : ""}` });
      }
    });

    try {
      await rpc.request("initialize", {
        clientInfo: { name: "slick-runner", title: "Slick runner", version: "0.1.0" },
        capabilities: null,
      });
      rpc.notify("initialized");
      const threadParams = {
        cwd: req.cwd,
        approvalPolicy: "untrusted",
        sandbox: o.sandbox,
        ...(o.model ? { model: o.model } : {}),
      };
      const started = threadId
        ? await rpc.request<{ thread: { id: string } }>("thread/resume", { threadId, ...threadParams })
        : await rpc.request<{ thread: { id: string } }>("thread/start", threadParams);
      threadId = started.thread.id;
      progress("started", true);
      const active = { rpc, threadId, turnId: null as string | null };
      this.#active.set(req.runId, active);
      const { turn } = await rpc.request<{ turn: { id: string } }>("turn/start", {
        threadId,
        input: text(req.prompt),
      });
      active.turnId = turn.id;
      if (stopReason) stop(stopReason);
      const done = await turnDone;
      if (stopReason) throw new Error(stopReason);
      if (done.status !== "completed") throw new Error(done.error ?? `turn ${done.status}`);
      return { sessionId: threadId, reply, costUsd };
    } catch (err) {
      if (stopReason) throw new Error(stopReason);
      throw err;
    } finally {
      clearTimeout(timer);
      req.signal.removeEventListener("abort", onCancel);
      this.#active.delete(req.runId);
      // Close stdin so Codex flushes the thread for resume; kill the tree if it lingers.
      child.stdin?.end();
      const gone = await Promise.race([exited.then(() => true), new Promise((r) => setTimeout(() => r(false), 5_000))]);
      if (!gone && pid !== undefined) o.killTree(pid);
    }
  }
}
