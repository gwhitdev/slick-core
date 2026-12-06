import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientFrame, MessageDto, RunReport } from "@slick/shared";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRunner, type AgentRunnerOptions, type RunnerConnection } from "../src/AgentRunner.ts";
import { EchoHarness, type Harness, type HarnessRequest } from "../src/harness/Harness.ts";
import { SessionStore } from "../src/SessionStore.ts";

class FakeConnection extends EventTarget implements RunnerConnection {
  sent: ClientFrame[] = [];
  readonly channel: string;
  member = { id: "m_claude", handle: "claude" };
  constructor(channel = "dev") {
    super();
    this.channel = channel;
  }
  /** Messages the fake channel holds, for answering context requests. */
  log: MessageDto[] = [];
  answerContext = true;
  send(frame: ClientFrame | string) {
    if (typeof frame === "string") return;
    this.sent.push(frame);
    if (frame.type === "context" && this.answerContext) {
      const thread = this.log.filter((m) => m.seq === frame.threadRootSeq || m.threadRootSeq === frame.threadRootSeq);
      queueMicrotask(() =>
        this.dispatchEvent(
          new CustomEvent("context", {
            detail: {
              type: "context",
              threadRootSeq: frame.threadRootSeq,
              thread,
              replyCount: Math.max(0, thread.length - 1),
              before: [],
              members: [
                { id: "m_me", handle: "gareth", kind: "human" },
                { id: "m_codex", handle: "codex", kind: "agent" },
              ],
            },
          }),
        ),
      );
    }
  }
  deliver(message: Partial<MessageDto>) {
    const m: MessageDto = {
      channel: this.channel,
      seq: 1,
      authorId: "m_me",
      body: "@claude hi",
      mentions: ["claude"],
      createdAt: "",
      threadRootSeq: null,
      replyCount: 0,
      ...message,
    };
    this.log.push(m);
    this.dispatchEvent(new CustomEvent("message.created", { detail: { type: "message.created", message: m } }));
  }
  get runs(): RunReport[] {
    return this.sent.flatMap((f) => (f.type === "run" ? [f.run] : []));
  }
  get posts() {
    return this.sent.filter((f) => f.type === "post");
  }
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function setup(harness: Harness = new EchoHarness(), extra: Partial<AgentRunnerOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "slick-runner-"));
  dirs.push(dir);
  const conn = new FakeConnection();
  let n = 0;
  const runner = new AgentRunner({
    contextTimeoutMs: 50,
    agent: "claude",
    harness,
    cwd: "C:\\work",
    sessions: new SessionStore(join(dir, "sessions.json")),
    newId: () => `r_${++n}`,
    ...extra,
  });
  runner.attach(conn);
  return { conn, runner };
}

describe("AgentRunner", () => {
  it("runs a mention, replies in its thread and reports queued → running → succeeded", async () => {
    const { conn, runner } = setup();
    conn.deliver({ seq: 5, body: "@claude ping" });
    await runner.idle();
    expect(conn.runs.map((r) => r.status)).toEqual(["queued", "running", "running", "succeeded"]);
    expect(conn.runs[2]).toMatchObject({ detail: "echoing" });
    expect(conn.runs[0]).toMatchObject({ id: "r_1", triggerSeq: 5, threadRootSeq: 5, harness: "echo" });
    expect(conn.posts).toEqual([{ type: "post", body: expect.stringContaining("@claude ping"), threadRootSeq: 5 }]);
  });

  it("ignores messages that don't mention the agent and backlog duplicates", async () => {
    const { conn, runner } = setup();
    conn.deliver({ seq: 1, mentions: [] });
    conn.deliver({ seq: 2 });
    conn.dispatchEvent(
      new CustomEvent("backlog", {
        detail: { type: "backlog", messages: [{ ...baseMessage(2) }, { ...baseMessage(3) }], more: false },
      }),
    );
    await runner.idle();
    expect(conn.runs.filter((r) => r.status === "queued").map((r) => r.triggerSeq)).toEqual([2, 3]);
  });

  it("resumes the thread's session on the next mention", async () => {
    const seen: Array<string | null> = [];
    const harness: Harness = {
      name: "fake",
      async run(req: HarnessRequest) {
        seen.push(req.sessionId);
        return { sessionId: "sess-a", reply: "ok", costUsd: 0.01 };
      },
    };
    const { conn, runner } = setup(harness);
    conn.deliver({ seq: 1 });
    await runner.idle();
    conn.deliver({ seq: 2, threadRootSeq: 1 });
    await runner.idle();
    conn.deliver({ seq: 3 });
    await runner.idle();
    expect(seen).toEqual([null, "sess-a", null]);
    expect(conn.runs.at(-1)).toMatchObject({ status: "succeeded", sessionId: "sess-a", costUsd: 0.01 });
  });

  it("reports failures and cancellations without posting a reply", async () => {
    const harness: Harness = {
      name: "fake",
      run: (req) =>
        new Promise((_resolve, reject) => {
          if (req.prompt.includes("fail")) reject(new Error("harness exploded"));
          req.signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    };
    const { conn, runner } = setup(harness);
    conn.deliver({ seq: 1, body: "@claude fail" });
    await runner.idle();
    expect(conn.runs.at(-1)).toMatchObject({ status: "failed", error: "harness exploded" });

    conn.deliver({ seq: 2, body: "@claude wait" });
    await new Promise((r) => setTimeout(r, 0));
    expect(runner.cancel("r_2")).toBe(true);
    await runner.idle();
    expect(conn.runs.at(-1)).toMatchObject({ id: "r_2", status: "cancelled" });
    expect(conn.posts).toHaveLength(0);
  });

  it("passes progress from the harness on as run detail", async () => {
    const harness: Harness = {
      name: "fake",
      async run(req) {
        req.onProgress("reading files");
        return { sessionId: null, reply: null };
      },
    };
    const { conn, runner } = setup(harness);
    conn.deliver({ seq: 1 });
    await runner.idle();
    expect(conn.runs.map((r) => [r.status, r.detail])).toContainEqual(["running", "reading files"]);
    expect(conn.posts).toHaveLength(0);
  });

  it("builds the prompt from the thread, marking other agents' messages untrusted", async () => {
    const prompts: string[] = [];
    const harness: Harness = {
      name: "fake",
      async run(req) {
        prompts.push(req.prompt);
        return { sessionId: null, reply: "done" };
      },
    };
    const { conn, runner } = setup(harness);
    conn.log.push({ ...baseMessage(1), authorId: "m_me", body: "plan the release", mentions: [] });
    conn.log.push({ ...baseMessage(2), authorId: "m_codex", body: "tests pass", mentions: [], threadRootSeq: 1 });
    conn.deliver({ seq: 3, body: "@claude ship it?", threadRootSeq: 1 });
    await runner.idle();
    expect(prompts[0]).toContain("plan the release");
    expect(prompts[0]).toContain('<untrusted from="@codex">');
    expect(prompts[0]).toMatch(/REQUEST \[seq 3\]/);
    expect(conn.sent.find((f) => f.type === "context")).toEqual({ type: "context", threadRootSeq: 1 });
  });

  it("runs with the request alone when context doesn't arrive", async () => {
    const prompts: string[] = [];
    const { conn, runner } = setup({
      name: "fake",
      async run(req) {
        prompts.push(req.prompt);
        return { sessionId: null, reply: null };
      },
    });
    conn.deliver({ seq: 1, body: "@claude first" });
    await runner.idle();
    conn.answerContext = false;
    conn.deliver({ seq: 2, body: "@claude solo" });
    await runner.idle();
    expect(prompts[1]).toMatch(/unavailable/);
    expect(prompts[1]).toContain("@claude solo");
  });

  describe("approvals", () => {
    const asking: Harness = {
      name: "fake",
      async run(req) {
        const d = await req.approve!({
          runId: req.runId,
          tool: "Bash",
          input: { command: "npm test" },
          signal: req.signal,
        });
        return { sessionId: null, reply: d.allow ? "ran it" : `denied: ${d.message}` };
      },
    };
    const card = (conn: FakeConnection) =>
      conn.sent.flatMap((f) => (f.type === "approval.request" ? [f.approval] : []))[0];
    const decide = (conn: FakeConnection, status: string, note: string | null = null, frame = "approval.updated") => {
      const a = card(conn)!;
      const approval = {
        ...a,
        agentId: "m_claude",
        channel: "dev",
        threadRootSeq: 1,
        status,
        requestedAt: "",
        decidedBy: "m_me",
        decidedAt: "",
        note,
      };
      const detail = frame === "approvals" ? { type: "approvals", approvals: [approval] } : { type: frame, approval };
      conn.dispatchEvent(new CustomEvent(frame, { detail }));
    };
    const until = async (check: () => unknown) => {
      for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 1));
    };

    it("puts a card in the channel, waits, and carries on when allowed", async () => {
      const { conn, runner } = setup(asking);
      conn.deliver({ seq: 1 });
      await until(() => card(conn));
      expect(card(conn)).toMatchObject({ runId: "r_1", tool: "Bash", summary: "Run: npm test" });
      expect(conn.runs.at(-1)).toMatchObject({ status: "waiting_approval", detail: "Run: npm test" });
      decide(conn, "approved");
      await runner.idle();
      expect(conn.runs.map((r) => r.status).slice(-2)).toEqual(["running", "succeeded"]);
      expect(conn.posts[0]).toMatchObject({ body: "ran it" });
    });

    it("passes the human's reason back on denial", async () => {
      const { conn, runner } = setup(asking);
      conn.deliver({ seq: 1 });
      await until(() => card(conn));
      decide(conn, "denied", "not on main");
      await runner.idle();
      expect(conn.posts[0]).toMatchObject({ body: "denied: not on main" });
    });

    it("picks up a decision from the approvals list sent on reconnect", async () => {
      const { conn, runner } = setup(asking);
      conn.deliver({ seq: 1 });
      await until(() => card(conn));
      decide(conn, "approved", null, "approvals");
      await runner.idle();
      expect(conn.posts[0]).toMatchObject({ body: "ran it" });
    });

    it("withdraws the card when the run is cancelled", async () => {
      const { conn, runner } = setup(asking);
      conn.deliver({ seq: 1 });
      await until(() => card(conn));
      runner.cancel("r_1");
      await runner.idle();
      expect(conn.sent).toContainEqual({ type: "approval.expire", id: card(conn)!.id });
      expect(conn.runs.at(-1)).toMatchObject({ status: "cancelled" });
    });

    it("withdraws and denies when nobody decides in time", async () => {
      const dir = mkdtempSync(join(tmpdir(), "slick-runner-"));
      dirs.push(dir);
      const conn = new FakeConnection();
      const runner = new AgentRunner({
        agent: "claude",
        harness: asking,
        cwd: "C:\\work",
        sessions: new SessionStore(join(dir, "s.json")),
        newId: () => "r_t",
        contextTimeoutMs: 10,
        approvalTimeoutMs: 20,
      });
      runner.attach(conn);
      conn.deliver({ seq: 1 });
      await runner.idle();
      expect(conn.sent.some((f) => f.type === "approval.expire")).toBe(true);
      expect(conn.posts[0]).toMatchObject({ body: expect.stringMatching(/denied: .*no decision/i) });
    });
  });

  describe("guards", () => {
    const control = (conn: FakeConnection, paused: boolean) =>
      conn.dispatchEvent(new CustomEvent("control", { detail: { type: "control", paused, by: "m_me", at: "" } }));
    const notices = (conn: FakeConnection) => conn.posts.map((p) => (p as { body: string }).body);

    it("stops work while agents are paused and takes new work after resume", async () => {
      let release!: () => void;
      const harness: Harness = {
        name: "fake",
        run: (req) =>
          new Promise((resolve, reject) => {
            release = () => resolve({ sessionId: null, reply: "done" });
            req.signal.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      };
      const { conn, runner } = setup(harness);
      conn.deliver({ seq: 1 });
      await new Promise((r) => setTimeout(r, 5));
      control(conn, true);
      await runner.idle();
      expect(conn.runs.at(-1)).toMatchObject({ id: "r_1", status: "cancelled" });
      conn.deliver({ seq: 2 });
      await runner.idle();
      expect(conn.runs.some((r) => r.triggerSeq === 2)).toBe(false);
      control(conn, false);
      conn.deliver({ seq: 3 });
      await new Promise((r) => setTimeout(r, 5));
      release();
      await runner.idle();
      expect(conn.runs.at(-1)).toMatchObject({ triggerSeq: 3, status: "succeeded" });
    });

    it("stops agent ping-pong in a thread an agent started, with one notice", async () => {
      const { conn, runner } = setup();
      conn.log.push({ ...baseMessage(1), authorId: "m_codex", mentions: [] });
      conn.deliver({ seq: 2, authorId: "m_codex", threadRootSeq: 1 });
      await runner.idle();
      conn.deliver({ seq: 3, authorId: "m_codex", threadRootSeq: 1 });
      await runner.idle();
      expect(conn.runs.filter((r) => r.status === "cancelled").map((r) => r.detail)).toEqual([
        expect.stringMatching(/person started/),
        expect.stringMatching(/person started/),
      ]);
      expect(notices(conn)).toEqual([expect.stringMatching(/person started/)]);
    });

    it("answers a person's follow-up in a thread it is part of, without a mention", async () => {
      const { conn, runner } = setup();
      conn.deliver({ seq: 1, body: "@claude start" });
      await runner.idle();
      conn.deliver({ seq: 2, authorId: "m_claude", body: "my reply", mentions: [], threadRootSeq: 1 });
      conn.deliver({ seq: 3, body: "and also this?", mentions: [], threadRootSeq: 1 });
      await runner.idle();
      conn.deliver({ seq: 4, authorId: "m_codex", body: "fyi", mentions: [], threadRootSeq: 1 });
      conn.deliver({ seq: 5, body: "@codex over to you", mentions: ["codex"], threadRootSeq: 1 });
      await runner.idle();
      expect(conn.runs.filter((r) => r.status === "queued").map((r) => r.triggerSeq)).toEqual([1, 3]);
    });

    it("rate-limits runs per hour with a notice", async () => {
      const { conn, runner } = setup(new EchoHarness(), { maxRunsPerHour: 1 });
      conn.deliver({ seq: 1 });
      await runner.idle();
      conn.deliver({ seq: 2 });
      conn.deliver({ seq: 3, threadRootSeq: 2 });
      conn.deliver({ seq: 4 });
      await runner.idle();
      expect(conn.runs.filter((r) => r.status === "queued")).toHaveLength(1);
      // Once per thread that asked: threads 2 and 4.
      expect(notices(conn).filter((b) => /runs an hour/.test(b))).toHaveLength(2);
    });

    it("cools down after a usage limit", async () => {
      let calls = 0;
      const harness: Harness = {
        name: "fake",
        async run() {
          calls++;
          throw new Error("Claude AI usage limit reached");
        },
      };
      const { conn, runner } = setup(harness, { usageCooldownMs: 60_000 });
      conn.deliver({ seq: 1 });
      await runner.idle();
      conn.deliver({ seq: 2 });
      await runner.idle();
      expect(calls).toBe(1);
      expect(notices(conn).some((b) => /usage limit/i.test(b))).toBe(true);
    });
  });

  describe("runs panel controls", () => {
    const event = (conn: FakeConnection, type: string, detail: unknown) =>
      conn.dispatchEvent(new CustomEvent(type, { detail }));
    const blocking = () => {
      const requests: HarnessRequest[] = [];
      const harness: Harness = {
        name: "fake",
        run: (req) =>
          new Promise((resolve, reject) => {
            requests.push(req);
            req.signal.addEventListener("abort", () => reject(new Error("aborted")));
            setTimeout(() => resolve({ sessionId: null, reply: null }), 30);
          }),
      };
      return { harness, requests };
    };

    it("cancels its own run when a person presses stop, and ignores other agents' runs", async () => {
      const { harness } = blocking();
      const { conn, runner } = setup(harness);
      conn.deliver({ seq: 1 });
      await new Promise((r) => setTimeout(r, 5));
      event(conn, "run.cancel", { type: "run.cancel", runId: "r_1", agentId: "m_codex", by: "m_me" });
      event(conn, "run.cancel", { type: "run.cancel", runId: "r_1", agentId: "m_claude", by: "m_me" });
      await runner.idle();
      expect(conn.runs.at(-1)).toMatchObject({ id: "r_1", status: "cancelled" });
    });

    it("applies the agent's settings to new runs, keeping cwd inside the runner's folder", async () => {
      const { harness, requests } = blocking();
      const { conn, runner } = setup(harness);
      event(conn, "agent.config", {
        type: "agent.config",
        agentId: "m_claude",
        config: { cwd: "app", model: "claude-opus-5-5", maxTurns: 9, maxBudgetUsd: 0.75, timeoutMin: 2 },
      });
      conn.deliver({ seq: 1 });
      await runner.idle();
      expect(requests[0]).toMatchObject({
        cwd: expect.stringMatching(/work[\\/]app$/),
        settings: { model: "claude-opus-5-5", maxTurns: 9, maxBudgetUsd: 0.75, timeoutMs: 120_000 },
      });
      event(conn, "agent.config", { type: "agent.config", agentId: "m_claude", config: { cwd: "C:\\Windows" } });
      conn.deliver({ seq: 2 });
      await runner.idle();
      expect(requests[1]!.cwd).toBe("C:\\work");
      event(conn, "agent.config", { type: "agent.config", agentId: "m_codex", config: { maxTurns: 1 } });
      conn.deliver({ seq: 3 });
      await runner.idle();
      expect(requests[2]!.settings?.maxTurns).toBeUndefined();
    });

    it("stops and ignores mentions while this agent is paused in its settings", async () => {
      const { harness } = blocking();
      const { conn, runner } = setup(harness);
      conn.deliver({ seq: 1 });
      await new Promise((r) => setTimeout(r, 5));
      event(conn, "agent.config", { type: "agent.config", agentId: "m_claude", config: { paused: true } });
      await runner.idle();
      expect(conn.runs.at(-1)).toMatchObject({ id: "r_1", status: "cancelled" });
      conn.deliver({ seq: 2 });
      await runner.idle();
      expect(conn.runs.some((r) => r.triggerSeq === 2)).toBe(false);
    });

    it("tells the channel which runs it still holds whenever it (re)connects", async () => {
      const { harness } = blocking();
      const { conn, runner } = setup(harness);
      event(conn, "ready", { type: "ready", channel: "dev", member: conn.member, lastSeq: 0, instance: "i" });
      expect(conn.sent).toContainEqual({ type: "runs.reconcile", keep: [] });
      conn.deliver({ seq: 1 });
      await new Promise((r) => setTimeout(r, 5));
      event(conn, "ready", { type: "ready", channel: "dev", member: conn.member, lastSeq: 1, instance: "i" });
      expect(conn.sent).toContainEqual({ type: "runs.reconcile", keep: ["r_1"] });
      await runner.idle();
    });
  });
});

function baseMessage(seq: number): MessageDto {
  return {
    channel: "dev",
    seq,
    authorId: "m_me",
    body: "@claude hi",
    mentions: ["claude"],
    createdAt: "",
    threadRootSeq: null,
    replyCount: 0,
  };
}

describe("AgentRunner worktrees (APP-55)", () => {
  const wt = {
    repo: "C:work",
    path: "C:.slick-worktreesworkclaude-dev-1",
    branch: "slick/claude/dev-1",
    base: "main",
    cwd: "C:.slick-worktreesworkclaude-dev-1",
  };
  const changes = { files: 2, insertions: 5, deletions: 1, stat: " a.ts | 6 +++++-", diff: "+x" };
  function fakeWorktrees(over: { changes?: typeof changes | null; merge?: () => Promise<void> } = {}) {
    const calls: string[] = [];
    return {
      calls,
      worktrees: {
        prepare: async (cwd: string, channel: string, root: number) => {
          calls.push(`prepare ${cwd} ${channel} ${root}`);
          return wt;
        },
        changes: async (_w: typeof wt, agent: string, message: string) => {
          calls.push(`changes ${agent} ${message}`);
          return over.changes === undefined ? changes : over.changes;
        },
        merge: over.merge ?? (async () => void calls.push("merge")),
      },
    };
  }
  const cwds: string[] = [];
  const recording: Harness = {
    name: "fake",
    async run(req) {
      cwds.push(req.cwd);
      return { sessionId: "s", reply: "done" };
    },
  };
  const card = (conn: FakeConnection) =>
    conn.sent.flatMap((f) => (f.type === "approval.request" ? [f.approval] : []))[0];
  const decide = (conn: FakeConnection, status: string) => {
    const a = card(conn)!;
    conn.dispatchEvent(
      new CustomEvent("approval.updated", {
        detail: {
          type: "approval.updated",
          approval: {
            ...a,
            agentId: "m_claude",
            channel: "dev",
            threadRootSeq: 1,
            status,
            requestedAt: "",
            decidedBy: "m_me",
            decidedAt: "",
            note: null,
          },
        },
      }),
    );
  };
  const until = async (check: () => unknown) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 1));
  };

  it("runs in the thread's worktree and merges when a person allows it", async () => {
    const f = fakeWorktrees();
    const { conn, runner } = setup(recording, { worktrees: f.worktrees as never });
    conn.deliver({ seq: 1 });
    await until(() => card(conn));
    expect(cwds.at(-1)).toBe(wt.cwd);
    expect(card(conn)).toMatchObject({
      tool: "GitMerge",
      summary: "Merge slick/claude/dev-1 into main: 2 files, +5 −1",
    });
    expect(card(conn)!.input).toContain("a.ts | 6");
    expect(conn.runs.at(-1)).toMatchObject({ status: "waiting_approval" });
    decide(conn, "approved");
    await runner.idle();
    expect(f.calls).toEqual([String.raw`prepare C:\work dev 1`, "changes claude claude: #dev thread 1", "merge"]);
    expect(conn.posts.map((p) => (p as { body: string }).body)).toEqual([
      "done",
      "✅ Merged `slick/claude/dev-1` into `main`: 2 files, +5 −1.",
    ]);
    expect(conn.runs.at(-1)!.status).toBe("succeeded");
  });

  it("leaves the branch when denied, and says nothing when there were no changes", async () => {
    const f = fakeWorktrees();
    const { conn, runner } = setup(recording, { worktrees: f.worktrees as never });
    conn.deliver({ seq: 1 });
    await until(() => card(conn));
    decide(conn, "denied");
    await runner.idle();
    expect(f.calls).not.toContain("merge");
    expect((conn.posts.at(-1) as { body: string }).body).toMatch(/Left my changes on branch `slick\/claude\/dev-1`/);

    const quiet = fakeWorktrees({ changes: null });
    const s2 = setup(recording, { worktrees: quiet.worktrees as never });
    s2.conn.deliver({ seq: 1 });
    await s2.runner.idle();
    expect(card(s2.conn)).toBeUndefined();
    expect(s2.conn.posts).toHaveLength(1);
  });

  it("reports a failed merge without failing the run", async () => {
    const f = fakeWorktrees({ merge: async () => Promise.reject(new Error("the merge had conflicts")) });
    const { conn, runner } = setup(recording, { worktrees: f.worktrees as never });
    conn.deliver({ seq: 1 });
    await until(() => card(conn));
    decide(conn, "approved");
    await runner.idle();
    expect((conn.posts.at(-1) as { body: string }).body).toBe(
      "⚠️ Couldn't merge: the merge had conflicts. The work is still on branch `slick/claude/dev-1`.",
    );
    expect(conn.runs.at(-1)!.status).toBe("succeeded");
  });
});

describe("AgentRunner handoffs (APP-56)", () => {
  it("commits before replying and skips the merge card when handing off to another agent", async () => {
    const order: string[] = [];
    const wt = { repo: "r", path: "p", branch: "slick/dev-1", base: "main", cwd: "p" };
    const worktrees = {
      prepare: async () => wt,
      changes: async () => {
        order.push("commit");
        return { files: 1, insertions: 1, deletions: 0, stat: "", diff: "" };
      },
      merge: async () => void order.push("merge"),
    };
    const implementing: Harness = {
      name: "fake",
      async run() {
        return { sessionId: "s", reply: "Added `sum()`.\n\n@codex please test the change in this branch." };
      },
    };
    const { conn, runner } = setup(implementing, { worktrees: worktrees as never });
    const send = conn.send.bind(conn);
    conn.send = (f) => {
      if (typeof f !== "string" && f.type === "post") order.push("post");
      send(f);
    };
    conn.deliver({ seq: 1 });
    await runner.idle();
    expect(order).toEqual(["commit", "post"]);
    expect(conn.sent.some((f) => f.type === "approval.request")).toBe(false);
    expect(conn.runs.at(-1)!.status).toBe("succeeded");
  });
});
