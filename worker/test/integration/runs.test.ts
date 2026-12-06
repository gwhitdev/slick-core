import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { accessJwt } from "../access";
import { seedAgent, seedChannels } from "../helpers";

const BASE = "https://slick.example.workers.dev";
const AGENT = "slick_runs-test-agent-00000000000000000000000000";
let human: Record<string, string>;

type Frame = Record<string, any> & { type: string };

async function open(channel: string, headers: Record<string, string>) {
  const res = await exports.default.fetch(
    new Request(`${BASE}/ws/channels/${channel}`, { headers: { Upgrade: "websocket", ...headers } }),
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  const frames: Frame[] = [];
  const waiters: Array<() => void> = [];
  let closed: { code: number; reason: string } | null = null;
  ws.addEventListener("message", (e) => {
    frames.push(JSON.parse(e.data as string));
    for (const w of waiters.splice(0)) w();
  });
  ws.addEventListener("close", (e) => {
    closed = { code: e.code, reason: e.reason };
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
  const waitClosed = async () => {
    while (!closed) await new Promise<void>((resolve) => waiters.push(resolve));
    return closed;
  };
  const send = (frame: unknown) => ws.send(JSON.stringify(frame));
  await next("ready");
  return { ws, next, send, waitClosed, frames };
}
const agent = (channel: string, runner?: string) =>
  open(channel, { Authorization: `Bearer ${AGENT}`, ...(runner ? { "X-Slick-Runner": runner } : {}) });
const person = async (channel: string) => open(channel, { "Cf-Access-Jwt-Assertion": await accessJwt() });
const report = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  type: "run",
  run: { id, status, triggerSeq: 1, threadRootSeq: null, harness: "echo", ...extra },
});

async function api(method: string, path: string, body?: unknown, headers = human) {
  const res = await exports.default.fetch(
    new Request(`${BASE}/api${path}`, {
      method,
      headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
  return { status: res.status, body: await res.json<any>() };
}

beforeAll(async () => {
  human = { "Cf-Access-Jwt-Assertion": await accessJwt({ email: "runs.owner@example.com" }) };
  await seedAgent("m_runs", "runs", AGENT);
  await seedChannels("runs-list", "runs-cancel", "runs-reconcile", "runs-connect", "runs-config", "runs-batch");
});

describe("runs", () => {
  it("lists a channel's recent runs over REST, newest first", async () => {
    const a = await agent("runs-list");
    a.send(report("r_list1", "running"));
    await a.next("run.updated");
    a.send(report("r_list1", "failed", { error: "boom", costUsd: 0.2 }));
    await a.next("run.updated");
    a.send(report("r_list2", "queued"));
    await a.next("run.updated");
    const { status, body } = await api("GET", "/channels/runs-list/runs");
    expect(status).toBe(200);
    expect(body.runs.map((r: { id: string }) => r.id)).toEqual(["r_list2", "r_list1"]);
    expect(body.runs[1]).toMatchObject({
      agentId: "m_runs",
      status: "failed",
      error: "boom",
      costUsd: 0.2,
      harness: "echo",
    });
    expect(body.runs[1].startedAt).toEqual(expect.any(String));
  });

  it("lets a person cancel an active run; the agent's sockets are told", async () => {
    const a = await agent("runs-cancel");
    const p = await person("runs-cancel");
    a.send(report("r_cancel", "running"));
    await p.next("run.updated");
    p.send({ type: "run.cancel", runId: "r_cancel" });
    expect(await a.next("run.cancel")).toMatchObject({ runId: "r_cancel", agentId: "m_runs", by: expect.any(String) });
    expect(
      await env.DB.prepare("SELECT 1 FROM audit_log WHERE action = 'run.cancel' AND target = 'r_cancel'").first(),
    ).toBeTruthy();

    a.send(report("r_cancel", "cancelled"));
    await p.next("run.updated");
    p.send({ type: "run.cancel", runId: "r_cancel" });
    expect((await p.next("error")).error).toMatch(/not active/i);
    a.send({ type: "run.cancel", runId: "r_cancel" });
    expect((await a.next("error")).error).toMatch(/people/i);
  });

  it("marks a restarted runner's lost runs failed and withdraws their cards", async () => {
    const a = await agent("runs-reconcile");
    a.send(report("r_lost", "waiting_approval"));
    await a.next("run.updated");
    a.send({
      type: "approval.request",
      approval: { id: "a_lost", runId: "r_lost", tool: "Bash", summary: "Run: x", input: "{}" },
    });
    await a.next("approval.updated");
    a.send(report("r_kept", "running"));
    await a.next("run.updated");
    a.send(report("r_done", "succeeded"));
    await a.next("run.updated");

    a.send({ type: "runs.reconcile", keep: ["r_kept"] });
    expect((await a.next("run.updated")).run).toMatchObject({
      id: "r_lost",
      status: "failed",
      error: expect.stringMatching(/runner restarted/),
    });
    expect((await a.next("approval.updated")).approval).toMatchObject({ id: "a_lost", status: "expired" });
    const kept = await env.DB.prepare("SELECT status FROM runs WHERE id = 'r_kept'").first<{ status: string }>();
    expect(kept?.status).toBe("running");
  });

  it("sends active runs to new sockets", async () => {
    const a = await agent("runs-connect");
    a.send(report("r_active", "running"));
    await a.next("run.updated");
    const p = await person("runs-connect");
    const runs = (await p.next("runs")).runs as Array<{ id: string }>;
    expect(runs.map((r) => r.id)).toContain("r_active");
  });

  it("writes detail-only progress to the channel without touching D1", async () => {
    const a = await agent("runs-batch");
    a.send(report("r_batch", "running"));
    await a.next("run.updated");
    // A marker the upsert would overwrite if it ran.
    await env.DB.prepare("UPDATE runs SET status = 'queued' WHERE id = 'r_batch'").run();
    a.send(report("r_batch", "running", { detail: "reading files" }));
    expect((await a.next("run.updated")).run).toMatchObject({ status: "running", detail: "reading files" });
    const row = await env.DB.prepare("SELECT status FROM runs WHERE id = 'r_batch'").first<{ status: string }>();
    expect(row?.status).toBe("queued");
  });
});

describe("agent settings", () => {
  it("lets a person set an agent's config, stores it and pushes it to the agent", async () => {
    const a = await agent("runs-config");
    expect(await a.next("agent.config")).toMatchObject({ agentId: "m_runs", config: {} });
    const put = await api("PUT", "/agents/m_runs/config", { cwd: "C:\\code\\app", maxTurns: 12, paused: true });
    expect(put.status).toBe(200);
    expect(put.body.config).toEqual({ cwd: "C:\\code\\app", maxTurns: 12, paused: true });
    expect(await a.next("agent.config")).toMatchObject({ agentId: "m_runs", config: { maxTurns: 12, paused: true } });
    expect((await api("GET", "/agents/m_runs/config")).body.config).toMatchObject({ maxTurns: 12 });
    const again = await agent("runs-config");
    expect((await again.next("agent.config")).config).toMatchObject({ paused: true });
    await api("PUT", "/agents/m_runs/config", {});
  });

  it("refuses agents and bad values", async () => {
    expect(
      (await api("PUT", "/agents/m_runs/config", { maxTurns: 1 }, { Authorization: `Bearer ${AGENT}` })).status,
    ).toBe(403);
    expect((await api("PUT", "/agents/m_runs/config", { maxTurns: -5 })).status).toBe(400);
    expect((await api("PUT", "/agents/m_nobody/config", {})).status).toBe(404);
  });
});

describe("one runner per agent", () => {
  it("closes the older runner's socket when a different runner connects", async () => {
    const first = await agent("runs-connect", "runner-a");
    const same = await agent("runs-connect", "runner-a");
    const second = await agent("runs-connect", "runner-b");
    expect(await first.waitClosed()).toMatchObject({ code: 4009 });
    expect(await same.waitClosed()).toMatchObject({ code: 4009 });
    second.send({ type: "hello" });
    expect(await second.next("hello")).toBeTruthy();
  });
});
