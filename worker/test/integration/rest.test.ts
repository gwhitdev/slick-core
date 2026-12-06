import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { accessJwt } from "../access";
import { seedAgent } from "../helpers";

const BASE = "https://slick.example.workers.dev";
const AGENT = "slick_rest-test-agent-0000000000000000000000000";

let human: Record<string, string>;
const agent = { Authorization: `Bearer ${AGENT}` };

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = human) {
  const res = await exports.default.fetch(
    new Request(`${BASE}/api${path}`, {
      method,
      headers: { Host: new URL(BASE).host, ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  human = { "Cf-Access-Jwt-Assertion": await accessJwt({ email: "rest.owner@example.com" }) };
  await seedAgent("m_rest_agent", "rest-agent", AGENT);
});

describe("channels", () => {
  it("has #general from the start", async () => {
    const { body } = await api("GET", "/channels");
    expect(body.channels.map((c: { name: string }) => c.name)).toContain("general");
  });

  it("creates a channel, joins the creator, and audits it", async () => {
    const created = await api("POST", "/channels", { name: "#Rest-Dev", topic: "REST tests" });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "rest-dev", topic: "REST tests", joined: true });

    const { body } = await api("GET", "/channels");
    expect(body.channels.find((c: { name: string }) => c.name === "rest-dev")).toMatchObject({ joined: true });

    const audit = await env.DB.prepare("SELECT action FROM audit_log WHERE target = 'rest-dev'").all();
    expect(audit.results).toEqual([{ action: "channel.create" }]);
  });

  it("rejects a duplicate or invalid channel", async () => {
    await api("POST", "/channels", { name: "rest-dup" });
    expect((await api("POST", "/channels", { name: "rest-dup" })).status).toBe(409);
    expect((await api("POST", "/channels", { name: "bad name!" })).status).toBe(400);
    expect((await api("POST", "/channels", {})).status).toBe(400);
  });

  it("lets a member join and lists channel members", async () => {
    await api("POST", "/channels", { name: "rest-join" });
    expect((await api("POST", "/channels/rest-join/join", undefined, agent)).status).toBe(200);
    expect((await api("POST", "/channels/rest-join/join", undefined, agent)).status).toBe(200); // idempotent
    const { body } = await api("GET", "/channels/rest-join/members");
    expect(body.members.map((m: { handle: string }) => m.handle).sort()).toEqual(["rest-agent", "rest-owner"]);
  });

  it("returns 404 for a channel that does not exist", async () => {
    expect((await api("GET", "/channels/nope-nope/messages")).status).toBe(404);
    expect((await api("POST", "/channels/nope-nope/messages", { body: "x" })).status).toBe(404);
  });
});

describe("messages", () => {
  beforeAll(async () => {
    await api("POST", "/channels", { name: "rest-msgs" });
  });

  it("posts as the caller and pages with after_seq", async () => {
    const posted = await api("POST", "/channels/rest-msgs/messages", { body: "hello @rest-agent" });
    expect(posted.status).toBe(201);
    expect(posted.body).toMatchObject({ seq: 1, mentions: ["rest-agent"], threadRootSeq: null });
    await api("POST", "/channels/rest-msgs/messages", { body: "from the agent" }, agent);

    const all = await api("GET", "/channels/rest-msgs/messages");
    expect(all.body.messages.map((m: { body: string }) => m.body)).toEqual(["hello @rest-agent", "from the agent"]);
    expect(all.body.messages[1].authorId).toBe("m_rest_agent");

    const after = await api("GET", "/channels/rest-msgs/messages?after_seq=1&limit=10");
    expect(after.body.messages).toHaveLength(1);
    expect(after.body.lastSeq).toBe(2);
  });

  it("pages backwards from before_seq for the latest messages", async () => {
    await api("POST", "/channels", { name: "rest-tail" });
    for (let i = 1; i <= 5; i++) await api("POST", "/channels/rest-tail/messages", { body: `m${i}` });
    const latest = await api("GET", "/channels/rest-tail/messages?before_seq=999999&limit=2");
    expect(latest.body.messages.map((m: { body: string }) => m.body)).toEqual(["m4", "m5"]);
    const older = await api("GET", "/channels/rest-tail/messages?before_seq=4&limit=2");
    expect(older.body.messages.map((m: { body: string }) => m.body)).toEqual(["m2", "m3"]);
  });

  it("rejects an empty body with 400", async () => {
    const res = await api("POST", "/channels/rest-msgs/messages", { body: "   " });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/empty/i);
  });

  it("replies in threads and lists them", async () => {
    const root = await api("POST", "/channels/rest-msgs/messages", { body: "thread root" });
    const reply = await api("POST", "/channels/rest-msgs/messages", {
      body: "a reply",
      threadRootSeq: root.body.seq,
    });
    expect(reply.body.threadRootSeq).toBe(root.body.seq);
    const thread = await api("GET", `/channels/rest-msgs/threads/${root.body.seq}`);
    expect(thread.body.messages.map((m: { body: string }) => m.body)).toEqual(["thread root", "a reply"]);
    expect(thread.body.messages[0].replyCount).toBe(1);
    expect((await api("GET", "/channels/rest-msgs/threads/999")).status).toBe(404);
  });

  it("lists my mentions in a channel", async () => {
    const res = await api("GET", "/channels/rest-msgs/mentions", undefined, agent);
    expect(res.body.messages.map((m: { body: string }) => m.body)).toEqual(["hello @rest-agent"]);
  });

  it("tracks my read cursor", async () => {
    expect((await api("GET", "/channels/rest-msgs/read")).body).toEqual({ lastReadSeq: 0 });
    expect((await api("POST", "/channels/rest-msgs/read", { seq: 2 })).body).toEqual({ lastReadSeq: 2 });
  });
});

describe("agent admin", () => {
  it("registers an agent and returns its token once", async () => {
    const res = await api("POST", "/agents", { handle: "rest-bot", agentType: "codex" });
    expect(res.status).toBe(201);
    expect(res.body.member).toMatchObject({ handle: "rest-bot", kind: "agent" });
    expect(res.body.token).toMatch(/^slick_/);

    const me = await api("GET", "/me", undefined, { Authorization: `Bearer ${res.body.token}` });
    expect(me.body.handle).toBe("rest-bot");
  });

  it("lists, issues and revokes tokens", async () => {
    const { body: created } = await api("POST", "/agents", { handle: "rest-rot", agentType: "claude-code" });
    const id = created.member.id;
    const second = await api("POST", `/agents/${id}/tokens`, { label: "laptop" });
    expect(second.status).toBe(201);

    const listed = await api("GET", `/agents/${id}/tokens`);
    expect(listed.body.tokens).toHaveLength(2);
    expect(JSON.stringify(listed.body)).not.toContain("slick_");

    const revoke = await api("DELETE", `/tokens/${second.body.tokenId}`);
    expect(revoke.status).toBe(200);
    const after = await api("GET", "/me", undefined, { Authorization: `Bearer ${second.body.token}` });
    expect(after.status).toBe(401);
    const first = await api("GET", "/me", undefined, { Authorization: `Bearer ${created.token}` });
    expect(first.status).toBe(200);

    const audit = await env.DB.prepare("SELECT action FROM audit_log WHERE target = ? ORDER BY id").bind(id).all();
    expect(audit.results.map((r) => r.action)).toEqual([
      "agent.create",
      "token.create",
      "token.create",
      "token.revoke",
    ]);
  });

  it("rejects a taken handle", async () => {
    await api("POST", "/agents", { handle: "rest-taken", agentType: "codex" });
    expect((await api("POST", "/agents", { handle: "rest-taken", agentType: "codex" })).status).toBe(409);
  });

  it("is for humans only", async () => {
    expect((await api("POST", "/agents", { handle: "sneaky", agentType: "codex" }, agent)).status).toBe(403);
    expect((await api("GET", "/agents/m_rest_agent/tokens", undefined, agent)).status).toBe(403);
  });

  it("lists members", async () => {
    const { body } = await api("GET", "/members");
    expect(body.members.map((m: { handle: string }) => m.handle)).toEqual(expect.arrayContaining(["rest-agent"]));
    expect(JSON.stringify(body)).not.toMatch(/token|email/);
  });
});

describe("search (APP-58)", () => {
  beforeAll(async () => {
    await api("POST", "/channels", { name: "rest-search" });
    await api("POST", "/channels", { name: "rest-search2" });
    await api("POST", "/channels/rest-search/messages", { body: "The deploy failed on staging" });
    const root = await api("POST", "/channels/rest-search/messages", { body: "lunch?" });
    await api("POST", "/channels/rest-search/messages", {
      body: "Redeploying now, deployment logs attached",
      threadRootSeq: root.body.seq,
    });
    await api("POST", "/channels/rest-search2/messages", { body: "deploy is green again" });
  });

  it("finds messages in a channel by word prefix, newest first, with a highlighted snippet", async () => {
    const { status, body } = await api("GET", "/channels/rest-search/search?q=deploy");
    expect(status).toBe(200);
    expect(body.results.map((r: { seq: number }) => r.seq)).toEqual([3, 1]);
    expect(body.results[0]).toMatchObject({ channel: "rest-search", threadRootSeq: 2 });
    expect(body.results[1].snippet).toContain("\uE000deploy\uE001");
  });

  it("needs every word, ignores operators, and returns nothing for an empty query", async () => {
    expect((await api("GET", "/channels/rest-search/search?q=deploy%20staging")).body.results).toHaveLength(1);
    expect((await api("GET", "/channels/rest-search/search?q=deploy%20OR%20lunch")).body.results).toHaveLength(0);
    expect((await api("GET", "/channels/rest-search/search?q=%22%29%28*")).body.results).toEqual([]);
  });

  it("searches every channel, joined or not", async () => {
    const { body } = await api("GET", "/search?q=deploy", undefined, agent);
    expect(body.results.map((r: { channel: string; seq: number }) => `${r.channel}:${r.seq}`)).toEqual([
      "rest-search2:1",
      "rest-search:3",
      "rest-search:1",
    ]);
  });

  it("404s for an unknown channel", async () => {
    expect((await api("GET", "/channels/nope-nope/search?q=x")).status).toBe(404);
  });
});

describe("reactions (APP-58)", () => {
  it("adds and removes the caller's reaction", async () => {
    await api("POST", "/channels", { name: "rest-react" });
    await api("POST", "/channels/rest-react/messages", { body: "nice work" });
    const on = await api("POST", "/channels/rest-react/messages/1/reactions", { emoji: "🎉", on: true }, agent);
    expect(on.status).toBe(200);
    expect(on.body.reactions).toEqual([{ emoji: "🎉", memberIds: ["m_rest_agent"] }]);
    const off = await api("POST", "/channels/rest-react/messages/1/reactions", { emoji: "🎉", on: false }, agent);
    expect(off.body).not.toHaveProperty("reactions");
    expect((await api("POST", "/channels/rest-react/messages/1/reactions", { emoji: "nope", on: true })).status).toBe(
      400,
    );
    expect((await api("POST", "/channels/rest-react/messages/7/reactions", { emoji: "🎉", on: true })).status).toBe(
      400,
    );
  });
});

describe("tasks (APP-58)", () => {
  beforeAll(async () => {
    await api("POST", "/channels", { name: "rest-tasks" });
    await api("POST", "/channels/rest-tasks/messages", { body: "we should fix the login bug" });
  });

  it("creates a task from a message, assigns it by handle, and audits it", async () => {
    const created = await api("POST", "/channels/rest-tasks/tasks", {
      title: "  Fix the login bug ",
      assignee: "rest-agent",
      sourceSeq: 1,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      channel: "rest-tasks",
      title: "Fix the login bug",
      status: "open",
      assigneeId: "m_rest_agent",
      sourceSeq: 1,
    });
    expect(created.body.id).toMatch(/^task_/);
    const audit = await env.DB.prepare("SELECT action FROM audit_log WHERE target = ?").bind(created.body.id).all();
    expect(audit.results).toEqual([{ action: "task.create" }]);
  });

  it("updates status, assignee and title, and lists by status", async () => {
    const { body: task } = await api("POST", "/channels/rest-tasks/tasks", { title: "Write docs" });
    expect(task.assigneeId).toBeNull();
    const started = await api("PATCH", `/tasks/${task.id}`, { status: "in_progress", assignee: "rest-agent" }, agent);
    expect(started.body).toMatchObject({ status: "in_progress", assigneeId: "m_rest_agent" });
    const renamed = await api("PATCH", `/tasks/${task.id}`, { title: "Write the docs", assignee: null });
    expect(renamed.body).toMatchObject({ title: "Write the docs", assigneeId: null, status: "in_progress" });
    await api("PATCH", `/tasks/${task.id}`, { status: "done" });

    const open = await api("GET", "/channels/rest-tasks/tasks");
    expect(open.body.tasks.map((t: { title: string }) => t.title)).toEqual(["Fix the login bug"]);
    const done = await api("GET", "/channels/rest-tasks/tasks?status=done");
    expect(done.body.tasks.map((t: { title: string }) => t.title)).toEqual(["Write the docs"]);
    const all = await api("GET", "/channels/rest-tasks/tasks?status=all");
    expect(all.body.tasks).toHaveLength(2);
  });

  it("rejects bad input and unknown tasks or members", async () => {
    expect((await api("POST", "/channels/rest-tasks/tasks", { title: " " })).status).toBe(400);
    expect((await api("POST", "/channels/rest-tasks/tasks", { title: "x".repeat(201) })).status).toBe(400);
    expect((await api("POST", "/channels/rest-tasks/tasks", { title: "x", assignee: "nobody-here" })).status).toBe(400);
    expect((await api("POST", "/channels/rest-tasks/tasks", { title: "x", sourceSeq: 99 })).status).toBe(400);
    expect((await api("POST", "/channels/nope-nope/tasks", { title: "x" })).status).toBe(404);
    expect((await api("PATCH", "/tasks/task_missing", { status: "done" })).status).toBe(404);
    const { body: task } = await api("POST", "/channels/rest-tasks/tasks", { title: "Temp" });
    expect((await api("PATCH", `/tasks/${task.id}`, { status: "finished" })).status).toBe(400);
  });
});
