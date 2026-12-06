import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { accessJwt } from "../access";
import { seedAgent } from "../helpers";

const AGENT = "slick_test-token-for-approvals-00000000000000";
const OTHER = "slick_test-token-for-approvals-other-000000000";
const base = "https://slick.example.workers.dev";

beforeAll(async () => {
  await seedAgent("m_apr", "apr", AGENT);
  await seedAgent("m_apr2", "apr2", OTHER);
});

type Frame = Record<string, any> & { type: string };

async function open(channel: string, auth: Record<string, string>) {
  const res = await exports.default.fetch(
    new Request(`${base}/ws/channels/${channel}`, { headers: { Upgrade: "websocket", ...auth } }),
  );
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
  const send = (frame: unknown) => ws.send(JSON.stringify(frame));
  await next("ready");
  return { ws, next, send };
}
const agent = (channel: string, token = AGENT) => open(channel, { Authorization: `Bearer ${token}` });
const human = async (channel: string) => open(channel, { "Cf-Access-Jwt-Assertion": await accessJwt() });

const startRun = async (a: Awaited<ReturnType<typeof agent>>, id: string) => {
  a.send({ type: "run", run: { id, status: "running", triggerSeq: 5, threadRootSeq: 4, harness: "claude" } });
  await a.next("run.updated");
};
const request = (id: string, runId: string) => ({
  type: "approval.request",
  approval: { id, runId, tool: "Bash", summary: "Run: npm test", input: '{"command":"npm test"}' },
});
const audit = (action: string, target: string) =>
  env.DB.prepare("SELECT actor_id, detail FROM audit_log WHERE action = ? AND target = ?").bind(action, target).first();

describe("approval cards", () => {
  it("lets an agent ask, broadcasts the card to the channel, and records it", async () => {
    const a = await agent("apr-ask");
    const h = await human("apr-ask");
    await startRun(a, "r_apr1");
    a.send(request("a_apr1", "r_apr1"));
    const card = (await h.next("approval.updated")).approval;
    expect(card).toMatchObject({
      id: "a_apr1",
      runId: "r_apr1",
      agentId: "m_apr",
      channel: "apr-ask",
      threadRootSeq: 4,
      tool: "Bash",
      summary: "Run: npm test",
      status: "pending",
      decidedBy: null,
    });
    expect(await audit("approval.request", "a_apr1")).toMatchObject({ actor_id: "m_apr" });
  });

  it("lets a human allow or deny once, with a reason, and tells the agent", async () => {
    const a = await agent("apr-decide");
    const h = await human("apr-decide");
    await startRun(a, "r_apr2");
    a.send(request("a_apr2", "r_apr2"));
    await a.next("approval.updated");
    h.send({ type: "approval.decide", id: "a_apr2", allow: false, message: "not on main" });
    const decided = (await a.next("approval.updated")).approval;
    expect(decided).toMatchObject({ status: "denied", note: "not on main", decidedBy: expect.any(String) });
    expect(decided.decidedAt).toEqual(expect.any(String));
    expect(await audit("approval.decide", "a_apr2")).toMatchObject({ actor_id: decided.decidedBy });

    h.send({ type: "approval.decide", id: "a_apr2", allow: true });
    expect((await h.next("error")).error).toMatch(/already decided|not found/i);
  });

  it("sends pending and recent approvals to anyone who connects", async () => {
    const a = await agent("apr-list");
    await startRun(a, "r_apr3");
    a.send(request("a_apr3", "r_apr3"));
    await a.next("approval.updated");
    const res = await exports.default.fetch(
      new Request(`${base}/ws/channels/apr-list`, {
        headers: { Upgrade: "websocket", "Cf-Access-Jwt-Assertion": await accessJwt() },
      }),
    );
    const ws = res.webSocket!;
    const got = new Promise<Frame>((resolve) =>
      ws.addEventListener("message", (e) => {
        const f = JSON.parse(e.data as string);
        if (f.type === "approvals") resolve(f);
      }),
    );
    ws.accept();
    expect((await got).approvals.map((x: { id: string }) => x.id)).toContain("a_apr3");
  });

  it("refuses agents deciding, humans requesting, and requests for someone else's run", async () => {
    const a = await agent("apr-rules");
    const other = await agent("apr-rules", OTHER);
    const h = await human("apr-rules");
    await startRun(a, "r_apr4");
    other.send(request("a_apr4x", "r_apr4"));
    expect((await other.next("error")).error).toMatch(/run/i);
    h.send(request("a_apr4h", "r_apr4"));
    expect((await h.next("error")).error).toMatch(/agents/i);
    a.send(request("a_apr4", "r_apr4"));
    await a.next("approval.updated");
    a.send({ type: "approval.decide", id: "a_apr4", allow: true });
    expect((await a.next("error")).error).toMatch(/humans/i);
  });

  it("lets the agent withdraw its own pending approval", async () => {
    const a = await agent("apr-expire");
    const h = await human("apr-expire");
    await startRun(a, "r_apr5");
    a.send(request("a_apr5", "r_apr5"));
    await h.next("approval.updated");
    a.send({ type: "approval.expire", id: "a_apr5" });
    expect((await h.next("approval.updated")).approval).toMatchObject({ id: "a_apr5", status: "expired" });
    h.send({ type: "approval.decide", id: "a_apr5", allow: true });
    expect((await h.next("error")).error).toMatch(/already decided|not found/i);
  });
});
