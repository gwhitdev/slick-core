import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedAgent } from "../helpers";

const TOKEN = "slick_test-token-for-runner-000000000000000000";
const OTHER = "slick_test-token-for-other-0000000000000000000";
const base = "https://slick.example.workers.dev";

beforeAll(async () => {
  await seedAgent("m_runner", "runner", TOKEN);
  await seedAgent("m_other", "other", OTHER);
});

function upgrade(path: string, headers: Record<string, string> = {}) {
  return exports.default.fetch(
    new Request(`${base}${path}`, {
      headers: { Upgrade: "websocket", Host: new URL(base).host, ...headers },
    }),
  );
}

type Frame = Record<string, unknown> & { type: string };

/** Opens a socket and returns a helper that waits for the next frame of a type. */
async function open(channel: string, token = TOKEN) {
  const res = await upgrade(`/ws/channels/${channel}`, { Authorization: `Bearer ${token}` });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  const frames: Frame[] = [];
  const waiters: Array<() => void> = [];
  ws.addEventListener("message", (e) => {
    frames.push(JSON.parse(e.data as string));
    for (const w of waiters.splice(0)) w();
  });
  ws.accept();
  const next = async (type: string): Promise<Frame> => {
    for (;;) {
      const i = frames.findIndex((f) => f.type === type);
      if (i >= 0) return frames.splice(i, 1)[0]!;
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  const send = (frame: unknown) => ws.send(typeof frame === "string" ? frame : JSON.stringify(frame));
  return { ws, next, send, frames };
}

describe("/ws/channels/:name", () => {
  it("rejects connections without a bearer token", async () => {
    const res = await upgrade("/ws/channels/dev");
    expect(res.status).toBe(401);
  });

  it("rejects an invalid token", async () => {
    const res = await upgrade("/ws/channels/dev", {
      Authorization: "Bearer slick_wrong-token-000000000000000000000000000",
    });
    expect(res.status).toBe(401);
  });

  it("requires a WebSocket upgrade", async () => {
    const res = await exports.default.fetch(
      new Request(`${base}/ws/channels/dev`, { headers: { Authorization: `Bearer ${TOKEN}` } }),
    );
    expect(res.status).toBe(426);
  });

  it("rejects browser requests from foreign origins", async () => {
    const res = await upgrade("/ws/channels/dev", {
      Authorization: `Bearer ${TOKEN}`,
      Origin: "https://evil.example",
    });
    expect(res.status).toBe(403);
  });

  it("rejects invalid channel names", async () => {
    const res = await upgrade("/ws/channels/Not%20Valid!", { Authorization: `Bearer ${TOKEN}` });
    expect(res.status).toBe(400);
  });

  it("greets with the member, channel and last seq", async () => {
    const { next } = await open("ws-ready");
    const ready = await next("ready");
    expect(ready).toMatchObject({ channel: "ws-ready", member: { id: "m_runner", handle: "runner" }, lastSeq: 0 });
    expect(ready.instance).toEqual(expect.any(String));
  });

  it("pushes message.created for messages posted elsewhere (e.g. MCP)", async () => {
    const { next } = await open("ws-push");
    await next("ready");
    await env.CHANNEL.getByName("ws-push").postMessage({ authorId: "me", body: "hello @runner" });
    const event = await next("message.created");
    expect(event.message).toMatchObject({ seq: 1, authorId: "me", body: "hello @runner", mentions: ["runner"] });
  });

  it("lets the runner post a reply as itself and broadcasts it", async () => {
    const { next, send } = await open("ws-reply");
    await next("ready");
    send({ type: "post", body: "on it" });
    expect(await next("posted")).toMatchObject({ seq: 1 });
    expect((await next("message.created")).message).toMatchObject({ authorId: "m_runner", body: "on it" });
  });

  it("backfills messages after a seq on resume", async () => {
    const stub = env.CHANNEL.getByName("ws-resume");
    await stub.postMessage({ authorId: "me", body: "one" });
    await stub.postMessage({ authorId: "me", body: "two" });
    const { next, send } = await open("ws-resume");
    expect(await next("ready")).toMatchObject({ lastSeq: 2 });
    send({ type: "resume", afterSeq: 1 });
    const backlog = await next("backlog");
    expect((backlog.messages as Array<{ body: string }>).map((m) => m.body)).toEqual(["two"]);
    expect(backlog.more).toBe(false);
  });

  it("answers hello with the Durable Object instance", async () => {
    const { next, send } = await open("ws-hello");
    const ready = await next("ready");
    send({ type: "hello" });
    expect(await next("hello")).toMatchObject({ instance: ready.instance, connections: 1 });
  });

  it("reports bad frames without closing", async () => {
    const { next, send } = await open("ws-bad");
    await next("ready");
    send("{");
    expect(await next("error")).toMatchObject({ error: expect.stringMatching(/json/i) });
    send({ type: "post", body: "   " });
    expect(await next("error")).toMatchObject({ error: expect.stringMatching(/empty/i) });
    send({ type: "hello" });
    expect(await next("hello")).toBeDefined();
  });

  it("posts thread replies and updates the root's reply count", async () => {
    const stub = env.CHANNEL.getByName("ws-thread");
    const root = await stub.postMessage({ authorId: "me", body: "root" });
    const { next, send } = await open("ws-thread");
    await next("ready");
    send({ type: "post", body: "reply", threadRootSeq: root.seq });
    expect((await next("message.created")).message).toMatchObject({ body: "reply", threadRootSeq: root.seq });
    expect((await next("message.updated")).message).toMatchObject({ seq: root.seq, replyCount: 1 });
  });

  it("reacts over the socket and broadcasts the updated message (APP-58)", async () => {
    const stub = env.CHANNEL.getByName("ws-react");
    await stub.postMessage({ authorId: "me", body: "deployed" });
    const { next, send } = await open("ws-react");
    await next("ready");
    send({ type: "react", seq: 1, emoji: "🚀", on: true });
    expect((await next("message.updated")).message).toMatchObject({
      seq: 1,
      reactions: [{ emoji: "🚀", memberIds: ["m_runner"] }],
    });
    send({ type: "react", seq: 1, emoji: "nope", on: true });
    expect((await next("error")).error).toMatch(/emoji/i);
  });

  it("relays typing to everyone else in the channel, without storing it (APP-58)", async () => {
    const a = await open("ws-typing");
    await a.next("ready");
    const b = await open("ws-typing", OTHER);
    await b.next("ready");
    b.send({ type: "typing", threadRootSeq: 4 });
    expect(await a.next("typing")).toEqual({ type: "typing", memberId: "m_other", handle: "other", threadRootSeq: 4 });
    b.send({ type: "hello" });
    await b.next("hello");
    expect(b.frames.some((f) => f.type === "typing")).toBe(false);
  });

  it("broadcasts task changes to the channel (APP-58)", async () => {
    await env.DB.prepare("INSERT OR IGNORE INTO channels (name) VALUES ('ws-tasks')").run();
    const { next } = await open("ws-tasks");
    await next("ready");
    await env.CHANNEL.getByName("ws-tasks").publishTask({
      id: "task_x",
      channel: "ws-tasks",
      title: "Ship it",
      status: "open",
      assigneeId: null,
      createdBy: "m_runner",
      sourceSeq: null,
      createdAt: "2026-12-04T00:00:00.000Z",
      updatedAt: "2026-12-04T00:00:00.000Z",
    });
    expect((await next("task.updated")).task).toMatchObject({ id: "task_x", title: "Ship it" });
  });

  it("broadcasts who is connected as members come and go", async () => {
    const a = await open("ws-presence");
    await a.next("ready");
    expect((await a.next("presence")).members).toEqual([{ id: "m_runner", handle: "runner" }]);

    const b = await open("ws-presence", OTHER);
    await b.next("ready");
    const both = await a.next("presence");
    expect((both.members as Array<{ handle: string }>).map((m) => m.handle).sort()).toEqual(["other", "runner"]);

    b.ws.close(1000, "bye");
    expect((await a.next("presence")).members).toEqual([{ id: "m_runner", handle: "runner" }]);
  });

  it("counts a member once however many sockets they have open", async () => {
    const a = await open("ws-presence-dupe");
    await a.next("presence");
    const a2 = await open("ws-presence-dupe");
    expect((await a2.next("presence")).members).toEqual([{ id: "m_runner", handle: "runner" }]);
  });

  it("stores read receipts", async () => {
    const stub = env.CHANNEL.getByName("ws-read");
    await stub.postMessage({ authorId: "me", body: "one" });
    const { next, send } = await open("ws-read");
    await next("ready");
    send({ type: "read", seq: 1 });
    expect(await next("read")).toMatchObject({ lastReadSeq: 1 });
    expect(await stub.readCursor("m_runner")).toBe(1);
  });

  it("broadcasts run status published to the channel", async () => {
    const { next } = await open("ws-runs");
    await next("ready");
    await env.CHANNEL.getByName("ws-runs").publishRun({
      id: "r_1",
      agentId: "m_runner",
      status: "running",
      triggerSeq: 1,
      threadRootSeq: null,
      updatedAt: "2026-12-04T00:00:00.000Z",
    });
    expect((await next("run.updated")).run).toMatchObject({ id: "r_1", status: "running" });
  });

  describe("run reports", () => {
    const report = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
      type: "run",
      run: { id, status, triggerSeq: 3, threadRootSeq: 2, harness: "echo", ...extra },
    });
    const row = (id: string) =>
      env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(id).first<Record<string, unknown>>();

    it("stores a run in D1 and broadcasts it", async () => {
      const { next, send } = await open("ws-run-store");
      await next("ready");
      send(report("r_store", "queued"));
      expect((await next("run.updated")).run).toMatchObject({
        id: "r_store",
        agentId: "m_runner",
        status: "queued",
        triggerSeq: 3,
        threadRootSeq: 2,
        harness: "echo",
      });
      expect(await row("r_store")).toMatchObject({
        agent_id: "m_runner",
        channel: "ws-run-store",
        status: "queued",
        harness: "echo",
        started_at: null,
      });
    });

    it("moves a run through its states and records times, session and cost", async () => {
      const { next, send } = await open("ws-run-life");
      await next("ready");
      send(report("r_life", "queued"));
      await next("run.updated");
      send(report("r_life", "running", { detail: "thinking" }));
      expect((await next("run.updated")).run).toMatchObject({ status: "running", detail: "thinking" });
      expect((await row("r_life"))?.started_at).toEqual(expect.any(String));
      send(report("r_life", "succeeded", { sessionId: "sess-1", costUsd: 0.25 }));
      expect((await next("run.updated")).run).toMatchObject({ status: "succeeded", costUsd: 0.25 });
      expect(await row("r_life")).toMatchObject({
        status: "succeeded",
        session_id: "sess-1",
        cost_usd: 0.25,
        ended_at: expect.any(String),
      });
    });

    it("applies reports sent back-to-back in order", async () => {
      const { next, send } = await open("ws-run-order");
      await next("ready");
      send(report("r_order", "queued"));
      send(report("r_order", "running"));
      send(report("r_order", "running", { detail: "started" }));
      const seen = [(await next("run.updated")).run, (await next("run.updated")).run, (await next("run.updated")).run];
      expect(seen.map((r) => (r as { status: string }).status)).toEqual(["queued", "running", "running"]);
      expect((await row("r_order"))?.status).toBe("running");
    });

    it("will not change a finished run", async () => {
      const { next, send } = await open("ws-run-final");
      await next("ready");
      send(report("r_final", "failed", { error: "boom" }));
      await next("run.updated");
      send(report("r_final", "running"));
      expect(await next("error")).toMatchObject({ error: expect.stringMatching(/finished|not yours/i) });
      expect((await row("r_final"))?.status).toBe("failed");
    });

    it("will not let one agent update another agent's run", async () => {
      const mine = await open("ws-run-owner");
      await mine.next("ready");
      mine.send(report("r_owned", "running"));
      await mine.next("run.updated");
      const theirs = await open("ws-run-owner", OTHER);
      await theirs.next("ready");
      theirs.send(report("r_owned", "cancelled"));
      expect(await theirs.next("error")).toMatchObject({ error: expect.stringMatching(/not yours/i) });
      expect((await row("r_owned"))?.status).toBe("running");
    });
  });

  describe("context requests", () => {
    it("returns the thread, earlier top-level messages and who wrote them", async () => {
      const stub = env.CHANNEL.getByName("ws-context");
      await stub.postMessage({ authorId: "m_other", body: "earlier" });
      const root = await stub.postMessage({ authorId: "m_other", body: "root @runner" });
      await stub.postMessage({ authorId: "m_runner", body: "reply one", threadRootSeq: root.seq });
      await stub.postMessage({ authorId: "m_other", body: "elsewhere" });
      const { next, send } = await open("ws-context");
      await next("ready");
      send({ type: "context", threadRootSeq: root.seq });
      const ctx = await next("context");
      expect(ctx.threadRootSeq).toBe(root.seq);
      expect((ctx.thread as Array<{ body: string }>).map((m) => m.body)).toEqual(["root @runner", "reply one"]);
      expect(ctx.replyCount).toBe(1);
      expect((ctx.before as Array<{ body: string }>).map((m) => m.body)).toEqual(["earlier"]);
      expect(ctx.members).toEqual(
        expect.arrayContaining([
          { id: "m_other", handle: "other", kind: "agent" },
          { id: "m_runner", handle: "runner", kind: "agent" },
        ]),
      );
    });

    it("includes connected agents that haven't written in the thread, for handoffs (APP-56)", async () => {
      const stub = env.CHANNEL.getByName("ws-context-agents");
      const root = await stub.postMessage({ authorId: "m_runner", body: "root" });
      const other = await open("ws-context-agents", OTHER);
      await other.next("ready");
      const { next, send } = await open("ws-context-agents");
      await next("ready");
      send({ type: "context", threadRootSeq: root.seq });
      const ctx = await next("context");
      expect(ctx.members).toEqual(expect.arrayContaining([{ id: "m_other", handle: "other", kind: "agent" }]));
    });

    it("keeps the root and the latest replies of a long thread", async () => {
      const stub = env.CHANNEL.getByName("ws-context-long");
      const root = await stub.postMessage({ authorId: "m_other", body: "root" });
      for (let i = 1; i <= 70; i++)
        await stub.postMessage({ authorId: "m_other", body: `r${i}`, threadRootSeq: root.seq });
      const { next, send } = await open("ws-context-long");
      await next("ready");
      send({ type: "context", threadRootSeq: root.seq });
      const ctx = await next("context");
      const bodies = (ctx.thread as Array<{ body: string }>).map((m) => m.body);
      expect(bodies[0]).toBe("root");
      expect(bodies.at(-1)).toBe("r70");
      expect(bodies).toHaveLength(61);
      expect(ctx.replyCount).toBe(70);
    });

    it("returns an empty thread for a root that doesn't exist", async () => {
      const { next, send } = await open("ws-context-missing");
      await next("ready");
      send({ type: "context", threadRootSeq: 99 });
      expect(await next("context")).toMatchObject({ threadRootSeq: 99, thread: [], replyCount: 0 });
    });
  });
});
