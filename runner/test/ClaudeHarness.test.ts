import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { ClaudeHarness, type QueryFn } from "../src/harness/ClaudeHarness.ts";
import type { HarnessRequest } from "../src/harness/Harness.ts";

type Msg = Record<string, unknown>;
const init = (status = "connected") => ({
  type: "system",
  subtype: "init",
  session_id: "sess-1",
  model: "claude-opus-5-5",
  mcp_servers: [{ name: "slick", status }],
});
const toolUse = (name: string) => ({
  type: "assistant",
  message: { content: [{ type: "tool_use", name, input: {} }] },
});
const text = (t: string) => ({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
const result = (subtype = "success", extra: Msg = {}) => ({
  type: "result",
  subtype,
  is_error: subtype !== "success",
  result: subtype === "success" ? "final answer" : undefined,
  total_cost_usd: 0.042,
  num_turns: 2,
  ...extra,
});

/** A fake query(): records its call and plays a script; the script can wait on the abort signal. */
function fakeQuery(script: (ctx: { options: any; prompt: AsyncIterable<any>; inputs: any[] }) => AsyncGenerator<Msg>) {
  const calls: Array<{ options: any; inputs: any[] }> = [];
  const query: QueryFn = ({ prompt, options }: any) => {
    const inputs: any[] = [];
    calls.push({ options, inputs });
    const it = prompt[Symbol.asyncIterator]();
    const reader = {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const n = await it.next();
          if (n.done) return;
          inputs.push(n.value);
          yield n.value;
        }
      },
    };
    return script({ options, prompt: reader, inputs }) as never;
  };
  return { query, calls };
}

async function first(prompt: AsyncIterable<any>) {
  for await (const m of prompt) return m;
}

function request(over: Partial<HarnessRequest> = {}): HarnessRequest {
  return {
    runId: "r_1",
    prompt: "context and request",
    sessionId: null,
    cwd: "C:\\work",
    signal: new AbortController().signal,
    onProgress: () => {},
    ...over,
  };
}

const base = { mcpUrl: "https://agents.example/mcp", slickToken: "slick_x", progressIntervalMs: 0, killTree: () => {} };

describe("ClaudeHarness", () => {
  it("runs a query with strict Slick MCP config, stdin prompt, limits and returns reply, session and cost", async () => {
    const { query, calls } = fakeQuery(async function* ({ prompt }) {
      await first(prompt);
      yield init();
      yield toolUse("mcp__slick__read_thread");
      yield text("working");
      yield result();
    });
    const progress: string[] = [];
    const h = new ClaudeHarness({ ...base, query, maxTurns: 7, maxBudgetUsd: 0.5 });
    const out = await h.run(request({ sessionId: "sess-0", onProgress: (d) => progress.push(d) }));
    expect(out).toEqual({ sessionId: "sess-1", reply: "final answer", costUsd: 0.042 });
    const { options, inputs } = calls[0]!;
    expect(inputs[0]).toMatchObject({ type: "user", message: { role: "user", content: "context and request" } });
    expect(options).toMatchObject({
      cwd: "C:\\work",
      resume: "sess-0",
      strictMcpConfig: true,
      settingSources: [],
      permissionMode: "default",
      maxTurns: 7,
      maxBudgetUsd: 0.5,
      mcpServers: {
        slick: { type: "http", url: "https://agents.example/mcp", headers: { Authorization: "Bearer slick_x" } },
      },
    });
    expect(options.env.MCP_TOOL_TIMEOUT).toBe("60000");
    expect(options.allowedTools).toContain("mcp__slick__read_thread");
    expect(options.allowedTools).toContain("mcp__slick__search_messages");
    expect(options.allowedTools).not.toContain("mcp__slick__react");
    expect(options.allowedTools).not.toContain("mcp__slick__post_message");
    expect(progress).toContain("using mcp__slick__read_thread");
  });

  it("fails fast when the Slick MCP server didn't connect", async () => {
    const { query } = fakeQuery(async function* () {
      yield init("failed");
      yield result();
    });
    await expect(new ClaudeHarness({ ...base, query }).run(request())).rejects.toThrow(/Slick MCP.*failed/);
  });

  it("turns error results (max turns, budget) into a failure with the reason", async () => {
    const { query } = fakeQuery(async function* () {
      yield init();
      yield result("error_max_turns");
      throw new Error("Claude Code returned an error result: max turns");
    });
    await expect(new ClaudeHarness({ ...base, query }).run(request())).rejects.toThrow(/error_max_turns/);
  });

  it("kills the claude process tree, then aborts, when the run is cancelled", async () => {
    const order: string[] = [];
    const { query } = fakeQuery(async function* ({ options }) {
      const proc = options.spawnClaudeCodeProcess({ command: "claude.exe", args: [], env: {}, signal: undefined });
      expect(proc.pid).toBe(4242);
      yield init();
      await new Promise<void>((resolve) =>
        options.abortController.signal.addEventListener("abort", () => {
          order.push("abort");
          resolve();
        }),
      );
      throw new Error("Operation aborted");
    });
    const spawn = vi.fn(() => Object.assign(new EventEmitter(), { pid: 4242, stderr: new EventEmitter() }));
    const killTree = vi.fn(() => order.push("kill"));
    const h = new ClaudeHarness({ ...base, query, spawn: spawn as never, killTree });
    const ctrl = new AbortController();
    const running = h.run(request({ signal: ctrl.signal }));
    await new Promise((r) => setTimeout(r, 5));
    ctrl.abort();
    await expect(running).rejects.toThrow();
    expect(killTree).toHaveBeenCalledWith(4242);
    expect(order).toEqual(["kill", "abort"]);
  });

  it("fails a run that passes its wall-clock timeout", async () => {
    const { query } = fakeQuery(async function* ({ options }) {
      yield init();
      await new Promise<void>((resolve) => options.abortController.signal.addEventListener("abort", () => resolve()));
      throw new Error("Operation aborted");
    });
    await expect(new ClaudeHarness({ ...base, query, timeoutMs: 20 }).run(request())).rejects.toThrow(/timed out/);
  });

  it("gates every tool outside the allow list in a fail-closed PreToolUse hook", async () => {
    const outputs: any[] = [];
    const { query, calls } = fakeQuery(async function* ({ options }) {
      yield init();
      const [matcher] = options.hooks.PreToolUse;
      const hook = matcher.hooks[0];
      const signal = new AbortController().signal;
      const pre = (tool_name: string, tool_input: unknown) =>
        hook({ hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "t" }, "t", { signal });
      outputs.push(await pre("Read", { file_path: "a" }));
      outputs.push(await pre("Bash", { command: "echo hi" }));
      outputs.push(await pre("Bash", { command: "rm -rf x" }));
      yield result();
    });
    let n = 0;
    const approve = vi.fn(async () => (n++ === 0 ? { allow: true } : { allow: false, message: "no" }));
    await new ClaudeHarness({ ...base, query }).run(request({ approve }));
    expect(calls[0]!.options.hooks.PreToolUse[0]).toMatchObject({ onFailure: "block" });
    expect(outputs[0]).toEqual({});
    expect(outputs[1].hookSpecificOutput).toMatchObject({ permissionDecision: "allow" });
    expect(outputs[2].hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: "no" });
    expect(approve).toHaveBeenCalledTimes(2);
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ tool: "Bash", input: { command: "echo hi" } }));
  });

  it("asks the runner to approve other tools, and denies them when it can't", async () => {
    const decisions: unknown[] = [];
    const { query } = fakeQuery(async function* ({ options }) {
      yield init();
      decisions.push(
        await options.canUseTool("Bash", { command: "rm -rf x" }, { signal: new AbortController().signal }),
      );
      yield result();
    });
    await new ClaudeHarness({ ...base, query }).run(request());
    expect(decisions[0]).toMatchObject({ behavior: "deny", message: expect.stringMatching(/approval/i) });

    const approve = vi.fn(async () => ({ allow: true }));
    await new ClaudeHarness({ ...base, query }).run(request({ approve }));
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ tool: "Bash", input: { command: "rm -rf x" } }));
    expect(decisions[1]).toMatchObject({ behavior: "allow" });
  });

  describe("with mySetup (the owner's own Claude Code setup)", () => {
    it("loads the owner's settings, MCP servers and connectors, runs in auto mode and keeps Slick on the agent's token", async () => {
      const { query, calls } = fakeQuery(async function* () {
        yield init();
        yield result();
      });
      await new ClaudeHarness({ ...base, query, mySetup: true }).run(request());
      const { options } = calls[0]!;
      expect(options).toMatchObject({
        settingSources: ["user", "project", "local"],
        permissionMode: "auto",
        mcpServers: { slick: { headers: { Authorization: "Bearer slick_x" } } },
      });
      expect(options.strictMcpConfig).toBeFalsy();
      // Every built-in tool, not the runner's short list.
      expect(options.tools).toBeUndefined();
      // No blanket hook: the owner's rules and auto mode decide, and only what they would ask about reaches Slick.
      expect(options.hooks?.PreToolUse).toBeUndefined();
      expect(options.allowedTools).toEqual(expect.arrayContaining(["mcp__slick__read_thread"]));
    });

    it("still asks in Slick for what auto mode can't decide", async () => {
      const decisions: unknown[] = [];
      const { query } = fakeQuery(async function* ({ options }) {
        yield init();
        decisions.push(
          await options.canUseTool("Bash", { command: "rm -rf x" }, { signal: new AbortController().signal }),
        );
        yield result();
      });
      const approve = vi.fn(async () => ({ allow: false, message: "no" }));
      await new ClaudeHarness({ ...base, query, mySetup: true }).run(request({ approve }));
      expect(approve).toHaveBeenCalledWith(expect.objectContaining({ tool: "Bash" }));
      expect(decisions[0]).toMatchObject({ behavior: "deny", message: "no" });
    });

    it("logs which MCP servers the session has", async () => {
      const { query } = fakeQuery(async function* () {
        yield {
          ...init(),
          mcp_servers: [
            { name: "slick", status: "connected" },
            { name: "claude.ai Linear", status: "connected" },
            { name: "claude.ai Gmail", status: "pending" },
          ],
        };
        yield result();
      });
      const lines: string[] = [];
      await new ClaudeHarness({ ...base, query, mySetup: true, log: (l) => lines.push(l) }).run(request());
      expect(lines.join("\n")).toMatch(
        /slick \(connected\), claude\.ai Linear \(connected\), claude\.ai Gmail \(pending\)/,
      );
    });
  });

  it("feeds a mid-run message to the active run as more user input", async () => {
    let h!: ClaudeHarness;
    const { query, calls } = fakeQuery(async function* ({ prompt }) {
      const it = prompt[Symbol.asyncIterator]();
      await it.next();
      yield init();
      expect(h.steer("r_1", "also check the tests")).toBe(true);
      await it.next();
      yield result();
    });
    h = new ClaudeHarness({ ...base, query });
    await h.run(request());
    expect(calls[0]!.inputs[1]).toMatchObject({ message: { content: "also check the tests" } });
    expect(h.steer("r_1", "too late")).toBe(false);
  });
});
