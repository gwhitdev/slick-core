import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { CodexHarness, codexConfigArgs, innerCommand } from "../src/harness/CodexHarness.ts";
import type { HarnessRequest } from "../src/harness/Harness.ts";

type Msg = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };

/** A scripted `codex app-server`: answers requests with `on[method]`, records everything it got. */
class FakeCodex extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 4242;
  got: Msg[] = [];
  replies = new Map<number, Msg>();
  #nextServerId = 1000;
  #waiters = new Map<number, (m: Msg) => void>();
  spawnArgs: { cmd: string; args: string[]; env: Record<string, string | undefined> } | null = null;

  handlers: Record<string, (params: Record<string, unknown>, fake: FakeCodex) => unknown>;

  constructor(on: Record<string, (params: Record<string, unknown>, fake: FakeCodex) => unknown>) {
    super();
    this.handlers = on;
    let buf = "";
    this.stdin.on("data", (d: Buffer) => {
      buf += String(d);
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        this.#handle(JSON.parse(line) as Msg);
      }
    });
    this.stdin.on("finish", () => this.exit());
  }

  exit() {
    this.stdout.end();
    this.emit("exit", 0);
  }

  send(m: object) {
    this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  }

  notify(method: string, params: object) {
    this.send({ method, params });
  }

  /** Sends a server→client request and resolves with the client's reply. */
  ask(method: string, params: object): Promise<Msg> {
    const id = this.#nextServerId++;
    const p = new Promise<Msg>((r) => this.#waiters.set(id, r));
    this.send({ id, method, params });
    return p;
  }

  #handle(m: Msg) {
    this.got.push(m);
    if (m.method === undefined && m.id !== undefined) {
      this.#waiters.get(m.id)?.(m);
      return;
    }
    if (m.id === undefined) return;
    const handler = this.handlers[m.method as string];
    const result = handler ? handler(m.params ?? {}, this) : {};
    Promise.resolve(result).then((r) => this.send({ id: m.id, result: r }));
  }
}

const turnDone = (fake: FakeCodex, status = "completed", error: string | null = null) =>
  fake.notify("turn/completed", {
    threadId: "th_1",
    turn: { id: "tu_1", status, error: error ? { message: error } : null },
  });

function harness(fake: FakeCodex, extra: Record<string, unknown> = {}) {
  const killTree = vi.fn();
  const h = new CodexHarness({
    mcpUrl: "https://slick.example/mcp",
    slickToken: "slk_test",
    codexPath: "codex.exe",
    codexConfigPath: "/nonexistent/config.toml",
    progressIntervalMs: 0,
    killTree,
    spawn: ((cmd: string, args: string[], opts: { env: Record<string, string | undefined> }) => {
      fake.spawnArgs = { cmd, args, env: opts.env };
      return fake;
    }) as never,
    ...extra,
  });
  return { h, killTree };
}

const request = (over: Partial<HarnessRequest> = {}): HarnessRequest => ({
  runId: "r_1",
  prompt: "hello codex",
  sessionId: null,
  cwd: "C:/work",
  signal: new AbortController().signal,
  onProgress: () => {},
  ...over,
});

const standard = (turn: (p: Record<string, unknown>, f: FakeCodex) => unknown = () => ({})) => ({
  initialize: () => ({ userAgent: "fake" }),
  "thread/start": () => ({ thread: { id: "th_1" } }),
  "thread/resume": (p: Record<string, unknown>) => ({ thread: { id: p.threadId } }),
  "turn/start": (p: Record<string, unknown>, f: FakeCodex) => {
    setTimeout(() => turn(p, f), 5);
    return { turn: { id: "tu_1" } };
  },
});

describe("codexConfigArgs", () => {
  it("switches off other MCP servers and points Slick at this agent's token", () => {
    const args = codexConfigArgs("https://x/mcp", '[mcp_servers.slick]\nurl="a"\n\n[mcp_servers.linear]\nurl="b"\n');
    const sets = args.filter((_, i) => i % 2 === 1);
    expect(args.filter((_, i) => i % 2 === 0).every((a) => a === "-c")).toBe(true);
    expect(sets).toContain("mcp_servers.linear.enabled=false");
    expect(sets).not.toContain("mcp_servers.slick.enabled=false");
    expect(sets).toContain('mcp_servers.slick.url="https://x/mcp"');
    expect(sets).toContain('mcp_servers.slick.bearer_token_env_var="SLICK_AGENT_TOKEN"');
    expect(sets).toContain('mcp_servers.slick.tools.read_channel.approval_mode="approve"');
    expect(sets.some((s) => s.includes("post_message"))).toBe(false);
  });
});

describe("innerCommand", () => {
  it("unwraps Codex's PowerShell invocation", () => {
    expect(innerCommand(`"C:\\Apps\\pwsh.exe" -Command 'echo hello-codex'`)).toBe("echo hello-codex");
    expect(innerCommand(`pwsh -Command 'Write-Output ''hi'''`)).toBe("Write-Output 'hi'");
    expect(innerCommand("npm test")).toBe("npm test");
  });
});

describe("CodexHarness", () => {
  it("starts a thread, runs a turn and returns the last agent message", async () => {
    const fake = new FakeCodex(
      standard((_p, f) => {
        f.notify("item/started", { item: { type: "mcpToolCall", id: "i1", server: "slick", tool: "whoami" } });
        f.notify("item/completed", { item: { type: "mcpToolCall", id: "i1", server: "slick", tool: "whoami" } });
        f.notify("item/completed", { item: { type: "agentMessage", id: "i2", text: "Hi from Codex" } });
        turnDone(f);
      }),
    );
    const { h } = harness(fake);
    const progress: string[] = [];
    const out = await h.run(request({ onProgress: (d) => progress.push(d) }));
    expect(out).toEqual({ sessionId: "th_1", reply: "Hi from Codex", costUsd: null });
    expect(progress).toEqual(["started", "using slick.whoami"]);
    const start = fake.got.find((m) => m.method === "thread/start")!;
    expect(start.params).toMatchObject({ cwd: "C:/work", approvalPolicy: "untrusted", sandbox: "workspace-write" });
    const turn = fake.got.find((m) => m.method === "turn/start")!;
    expect(turn.params).toMatchObject({ threadId: "th_1", input: [{ type: "text", text: "hello codex" }] });
    // The prompt and token never go on the command line.
    expect(fake.spawnArgs!.args.join(" ")).not.toContain("hello codex");
    expect(fake.spawnArgs!.args.join(" ")).not.toContain("slk_test");
    expect(fake.spawnArgs!.env.SLICK_AGENT_TOKEN).toBe("slk_test");
  });

  it("resumes an existing thread with the agent's settings", async () => {
    const fake = new FakeCodex(standard((_p, f) => turnDone(f)));
    const { h } = harness(fake);
    const out = await h.run(request({ sessionId: "th_old", settings: { model: "gpt-5.5" } }));
    expect(out.sessionId).toBe("th_old");
    expect(fake.got.find((m) => m.method === "thread/resume")!.params).toMatchObject({
      threadId: "th_old",
      model: "gpt-5.5",
    });
  });

  it("turns command and file approvals into Slick approval cards", async () => {
    let decisions: Msg[] = [];
    const fake = new FakeCodex(
      standard(async (_p, f) => {
        f.notify("item/started", {
          item: { type: "fileChange", id: "fc", changes: [{ path: "a.txt", kind: { type: "add" }, diff: "+hi" }] },
        });
        decisions = await Promise.all([
          f.ask("item/commandExecution/requestApproval", {
            threadId: "th_1",
            turnId: "tu_1",
            itemId: "c1",
            command: "npm test",
            cwd: "C:/work",
          }),
          f.ask("item/fileChange/requestApproval", { threadId: "th_1", turnId: "tu_1", itemId: "fc" }),
        ]);
        turnDone(f);
      }),
    );
    const { h } = harness(fake);
    const approve = vi.fn(async ({ tool }: { tool: string; input: Record<string, unknown> }) => ({
      allow: tool === "PowerShell",
    }));
    await h.run(request({ approve }));
    expect(approve.mock.calls.map((c) => [c[0].tool, c[0].input])).toEqual([
      ["PowerShell", { command: "npm test", cwd: "C:/work" }],
      ["ApplyPatch", { files: ["a.txt"], diff: "+hi" }],
    ]);
    expect(decisions.map((d) => d.result)).toEqual([{ decision: "accept" }, { decision: "decline" }]);
  });

  it("declines everything when approvals aren't available", async () => {
    let reply: Msg | null = null;
    const fake = new FakeCodex(
      standard(async (_p, f) => {
        reply = await f.ask("item/commandExecution/requestApproval", { itemId: "c1", command: "rm -rf /" });
        turnDone(f);
      }),
    );
    await harness(fake).h.run(request());
    expect(reply!.result).toEqual({ decision: "decline" });
  });

  it("asks before an MCP tool that isn't pre-approved", async () => {
    let reply: Msg | null = null;
    const fake = new FakeCodex(
      standard(async (_p, f) => {
        f.notify("item/started", {
          item: {
            type: "mcpToolCall",
            id: "m1",
            server: "slick",
            tool: "post_message",
            arguments: { channel: "dev", body: "hi" },
          },
        });
        reply = await f.ask("mcpServer/elicitation/request", {
          threadId: "th_1",
          turnId: "tu_1",
          serverName: "slick",
          mode: "form",
          message: "Allow post_message?",
          requestedSchema: { type: "object", properties: {} },
          _meta: null,
        });
        turnDone(f);
      }),
    );
    const approve = vi.fn(async (_r: { tool: string; input: Record<string, unknown> }) => ({ allow: true }));
    await harness(fake).h.run(request({ approve }));
    expect(approve.mock.calls[0]![0]).toMatchObject({
      tool: "mcp__slick__post_message",
      input: { channel: "dev", body: "hi", message: "Allow post_message?" },
    });
    expect(reply!.result).toEqual({ action: "accept", content: {}, _meta: null });
  });

  it("steers the active turn", async () => {
    let steered: Record<string, unknown> | null = null;
    const fake = new FakeCodex({
      ...standard(),
      "turn/steer": (p, f) => {
        steered = p;
        setTimeout(() => turnDone(f), 5);
        return { turnId: "tu_1" };
      },
    });
    const { h } = harness(fake);
    expect(h.steer("r_1", "too early")).toBe(false);
    const run = h.run(request());
    await vi.waitFor(() => expect(fake.got.some((m) => m.method === "turn/start")).toBe(true));
    await vi.waitFor(() => expect(h.steer("r_1", "also this")).toBe(true));
    await run;
    expect(steered).toMatchObject({ threadId: "th_1", expectedTurnId: "tu_1", input: [{ text: "also this" }] });
  });

  it("interrupts and kills the process tree on cancel", async () => {
    const fake = new FakeCodex({ ...standard(), "turn/interrupt": () => ({}) });
    const { h, killTree } = harness(fake);
    const ac = new AbortController();
    const run = h.run(request({ signal: ac.signal }));
    await vi.waitFor(() => expect(fake.got.some((m) => m.method === "turn/start")).toBe(true));
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    await expect(run).rejects.toThrow("cancelled");
    expect(fake.got.find((m) => m.method === "turn/interrupt")!.params).toEqual({ threadId: "th_1", turnId: "tu_1" });
    expect(killTree).toHaveBeenCalledWith(4242);
  });

  it("stops after maxTurns tool steps", async () => {
    const fake = new FakeCodex(
      standard((_p, f) => {
        for (const id of ["a", "b", "c"]) {
          f.notify("item/completed", { item: { type: "commandExecution", id, command: "ls" } });
        }
      }),
    );
    const { h, killTree } = harness(fake);
    await expect(h.run(request({ settings: { maxTurns: 2 } }))).rejects.toThrow("stopped after 2 tool steps (max 2)");
    expect(killTree).toHaveBeenCalled();
  });

  it("estimates cost from token usage and stops over budget", async () => {
    const usage = (input: number, cached: number, output: number) => ({
      threadId: "th_1",
      turnId: "tu_1",
      tokenUsage: {
        total: { inputTokens: input, cachedInputTokens: cached, outputTokens: output },
        last: {},
        modelContextWindow: null,
      },
    });
    const fake = new FakeCodex(
      standard((_p, f) => {
        f.notify("thread/tokenUsage/updated", usage(1_000_000, 0, 0));
        f.notify("thread/tokenUsage/updated", usage(3_000_000, 1_000_000, 100_000));
      }),
    );
    const { h } = harness(fake, { rates: { input: 1, cachedInput: 0.1, output: 10 }, maxBudgetUsd: 2.5 });
    // 2M uncached * $1 + 1M cached * $0.10 + 0.1M out * $10 = $3.10 > $2.50
    await expect(h.run(request())).rejects.toThrow("budget of $2.5 reached");
  });

  it("reports a failed turn", async () => {
    const fake = new FakeCodex(standard((_p, f) => turnDone(f, "failed", "usage limit reached")));
    await expect(harness(fake).h.run(request())).rejects.toThrow("usage limit reached");
  });

  it("fails cleanly if the app-server dies", async () => {
    const fake = new FakeCodex(standard((_p, f) => f.exit()));
    await expect(harness(fake).h.run(request())).rejects.toThrow("Codex app-server exited");
  });
});
