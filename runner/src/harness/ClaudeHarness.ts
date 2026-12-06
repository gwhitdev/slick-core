import { type ChildProcess, execFileSync, spawn as nodeSpawn } from "node:child_process";
import type { Options, SDKMessage, SDKUserMessage, query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import type { Harness, HarnessRequest, HarnessResult } from "./Harness.ts";

export type QueryFn = typeof sdkQuery;

/** Slick tools that only read; everything else needs a human's approval. */
export const SLICK_READ_TOOLS = [
  "whoami",
  "list_channels",
  "list_members",
  "read_channel",
  "read_thread",
  "search_messages",
  "list_tasks",
  "get_mentions",
  "mark_read",
].map((t) => `mcp__slick__${t}`);

export interface ClaudeHarnessOptions {
  mcpUrl: string;
  slickToken: string;
  model?: string;
  /**
   * Run with the owner's own Claude Code setup: their settings, permission rules, plugins,
   * MCP servers and claude.ai connectors, in auto mode. Only what auto mode and their rules
   * would ask about comes to Slick as an approval card. Off: a locked-down session.
   */
  mySetup?: boolean;
  /** Built-in Claude Code tools the agent may use (each still needs approval unless in allowedTools). */
  tools?: string[];
  /** Tools that run without asking. */
  allowedTools?: string[];
  maxTurns?: number;
  /** Soft ceiling: the SDK checks it after each model call (APP-36). */
  maxBudgetUsd?: number;
  /** Wall-clock limit for one run. */
  timeoutMs?: number;
  /** At most one progress line per interval, to keep run-log writes down. */
  progressIntervalMs?: number;
  log?: (line: string) => void;
  query?: QueryFn;
  spawn?: typeof nodeSpawn;
  killTree?: (pid: number) => void;
}

/** Hooks time out after this; approvals give up sooner (the runner's approval timeout). */
const APPROVAL_HOOK_TIMEOUT_S = 2 * 60 * 60;

const toToolInput = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : { value: v };

const definedOnly = <T extends object>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

/** Kills a process and everything it started. On Windows this must run while the parent is alive (APP-36). */
export function killProcessTree(pid: number): void {
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** A queue the SDK reads user messages from (stdin stream-json), so the prompt never touches argv. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  #items: SDKUserMessage[] = [];
  #wake: (() => void) | null = null;
  closed = false;

  push(text: string): boolean {
    if (this.closed) return false;
    this.#items.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null });
    this.#wake?.();
    return true;
  }

  close(): void {
    this.closed = true;
    this.#wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    for (;;) {
      const next = this.#items.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
      this.#wake = null;
    }
  }
}

/** Runs Claude Code through the Agent SDK (APP-50). */
export class ClaudeHarness implements Harness {
  readonly name = "claude";
  readonly #opts: Required<Omit<ClaudeHarnessOptions, "model">> & { model?: string };
  readonly #inputs = new Map<string, InputQueue>();

  constructor(opts: ClaudeHarnessOptions) {
    this.#opts = {
      mySetup: false,
      tools: ["Read", "Glob", "Grep", "Edit", "Write", "Bash"],
      allowedTools: ["Read", "Glob", "Grep", ...SLICK_READ_TOOLS],
      maxTurns: 30,
      maxBudgetUsd: 2,
      timeoutMs: 20 * 60_000,
      progressIntervalMs: 3_000,
      log: () => {},
      query: undefined as never,
      spawn: nodeSpawn,
      killTree: killProcessTree,
      ...opts,
    };
  }

  steer(runId: string, text: string): boolean {
    return this.#inputs.get(runId)?.push(text) ?? false;
  }

  async run(req: HarnessRequest): Promise<HarnessResult> {
    const o = { ...this.#opts, ...definedOnly(req.settings ?? {}) };
    const query = o.query ?? (await import("@anthropic-ai/claude-agent-sdk")).query;
    const input = new InputQueue();
    input.push(req.prompt);
    this.#inputs.set(req.runId, input);

    const abortController = new AbortController();
    let pid: number | undefined;
    let stopReason: "cancelled" | "timeout" | null = null;
    const stop = (why: "cancelled" | "timeout") => {
      if (stopReason) return;
      stopReason = why;
      input.close();
      // Kill the tree while claude.exe is alive, then let the SDK wind down.
      if (pid !== undefined) o.killTree(pid);
      abortController.abort();
    };
    const onCancel = () => stop("cancelled");
    if (req.signal.aborted) onCancel();
    req.signal.addEventListener("abort", onCancel);
    const timer = setTimeout(() => stop("timeout"), o.timeoutMs);

    const preApproved = new Set(o.allowedTools);
    const gate = async (tool: string, toolInput: Record<string, unknown>, signal: AbortSignal) => {
      if (!req.approve) {
        return { allow: false, message: `${tool} needs a human's approval, and approvals aren't available here.` };
      }
      progress(`waiting for approval: ${tool}`, true);
      const decision = await req.approve({ runId: req.runId, tool, input: toolInput, signal });
      return { allow: decision.allow, message: decision.message ?? "Denied by a human in Slick." };
    };

    let lastProgress = 0;
    const progress = (detail: string, force = false) => {
      const now = Date.now();
      if (!force && now - lastProgress < o.progressIntervalMs) return;
      lastProgress = now;
      req.onProgress(detail);
    };

    const env: Record<string, string | undefined> = { ...process.env, MCP_TOOL_TIMEOUT: "60000" };
    delete env.SLICK_CLAUDE_TOKEN;
    const gatedHook: Options["hooks"] = {
      PreToolUse: [
        {
          timeout: APPROVAL_HOOK_TIMEOUT_S,
          onFailure: "block",
          hooks: [
            async (hookInput, _id, { signal }) => {
              if (hookInput.hook_event_name !== "PreToolUse") return {};
              if (preApproved.has(hookInput.tool_name)) return {};
              const decision = await gate(hookInput.tool_name, toToolInput(hookInput.tool_input), signal);
              return {
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: decision.allow ? "allow" : "deny",
                  permissionDecisionReason: decision.allow ? "Allowed by a human in Slick" : decision.message,
                },
              };
            },
          ],
        },
      ],
    };
    // Locked down (default): only the Slick server, no settings, a short tool list, and
    // every tool outside allowedTools gated. Claude Code auto-approves commands it judges
    // read-only (e.g. `echo`) before canUseTool is asked, so the gate is a PreToolUse hook
    // that fails closed; canUseTool stays as a backstop.
    // mySetup: the owner's settings, servers and connectors in auto mode; canUseTool only
    // hears about what auto mode and their rules would ask the owner.
    const access: Partial<Options> = o.mySetup
      ? { settingSources: ["user", "project", "local"], permissionMode: "auto", allowedTools: SLICK_READ_TOOLS }
      : {
          strictMcpConfig: true,
          settingSources: [],
          tools: o.tools,
          allowedTools: o.allowedTools,
          permissionMode: "default",
          hooks: gatedHook,
        };
    const options: Options = {
      cwd: req.cwd,
      abortController,
      mcpServers: {
        slick: {
          type: "http",
          url: o.mcpUrl,
          headers: { Authorization: `Bearer ${o.slickToken}` },
          alwaysLoad: true,
        } as never,
      },
      ...access,
      maxTurns: o.maxTurns,
      maxBudgetUsd: o.maxBudgetUsd,
      env,
      ...(o.model ? { model: o.model } : {}),
      ...(req.sessionId ? { resume: req.sessionId } : {}),
      canUseTool: async (tool, toolInput, { signal }) => {
        const decision = await gate(tool, toolInput, signal);
        return decision.allow
          ? { behavior: "allow", updatedInput: toolInput }
          : { behavior: "deny", message: decision.message };
      },
      spawnClaudeCodeProcess: (spawnOpts) => {
        const child: ChildProcess = o.spawn(spawnOpts.command, spawnOpts.args, {
          cwd: spawnOpts.cwd,
          env: spawnOpts.env as NodeJS.ProcessEnv,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          ...(spawnOpts.signal ? { signal: spawnOpts.signal } : {}),
        });
        pid = child.pid;
        child.stderr?.on("data", (d: Buffer) => o.log(`[claude] ${String(d).trimEnd()}`));
        return child as never;
      },
    };

    let sessionId = req.sessionId;
    let text = "";
    let result: Extract<SDKMessage, { type: "result" }> | null = null;
    try {
      for await (const msg of query({ prompt: input, options })) {
        if (msg.type === "system" && msg.subtype === "init") {
          sessionId = msg.session_id;
          const slick = msg.mcp_servers.find((s) => s.name === "slick");
          if (o.mySetup) o.log(`[claude] MCP: ${msg.mcp_servers.map((s) => `${s.name} (${s.status})`).join(", ")}`);
          if (slick?.status !== "connected") {
            throw new Error(`Slick MCP server ${slick ? slick.status : "missing"}: check the agent's token`);
          }
          progress("started");
        } else if (msg.type === "assistant") {
          for (const block of msg.message.content) {
            if (block.type === "tool_use") progress(`using ${block.name}`);
            else if (block.type === "text") text = block.text;
          }
        } else if (msg.type === "result") {
          result = msg;
          input.close();
        }
      }
    } catch (err) {
      // Error results end the stream with a throw after the result message (APP-36).
      if (!result && !stopReason) throw err;
    } finally {
      clearTimeout(timer);
      req.signal.removeEventListener("abort", onCancel);
      input.close();
      this.#inputs.delete(req.runId);
    }

    if (stopReason === "timeout") throw new Error(`timed out after ${Math.round(o.timeoutMs / 1000)} s`);
    if (stopReason === "cancelled") throw new Error("cancelled");
    if (!result) throw new Error("Claude Code ended without a result");
    if (result.subtype !== "success") {
      const errors = (result as { errors?: string[] }).errors?.filter(Boolean) ?? [];
      throw new Error(
        `${result.subtype} after ${result.num_turns} turns${errors.length ? `: ${errors.join("; ")}` : ""}`,
      );
    }
    return { sessionId, reply: result.result || text || null, costUsd: result.total_cost_usd };
  }
}
