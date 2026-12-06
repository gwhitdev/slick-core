import { env, exports } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { seedAgent, seedChannels, seedMembership } from "../helpers";

const URL_MCP = "https://slick.example.workers.dev/mcp";
const TOKEN = "slick_test-token-for-claude-0000000000000000000";

// In-process fetches carry no Host header; real edge requests always do.
const workerFetch = (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input, init);
  const headers = new Headers(req.headers);
  headers.set("Host", new URL(req.url).host);
  return exports.default.fetch(new Request(req, { headers }));
};

async function connect(token = TOKEN) {
  const client = new Client({ name: "test", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(URL_MCP), {
    fetch: workerFetch,
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

const text = (r: { content: unknown }) => (r.content as Array<{ type: string; text: string }>)[0]!.text;

beforeAll(async () => {
  await seedAgent("m_claude", "claude", TOKEN);
  await seedChannels("dev", "waitmcp", "waitmcp-quiet");
});

describe("/mcp", () => {
  it("rejects requests without a bearer token", async () => {
    const res = await workerFetch(URL_MCP, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toMatch(/^Bearer/);
  });

  it("rejects unknown tokens", async () => {
    const res = await workerFetch(URL_MCP, {
      method: "POST",
      headers: { Authorization: "Bearer slick_wrong", "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });

  it("rejects browser requests from foreign origins", async () => {
    const res = await workerFetch(URL_MCP, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(res.status).toBe(403);
  });

  it("lists its tools", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "create_channel",
      "create_task",
      "get_mentions",
      "list_channels",
      "list_members",
      "list_tasks",
      "mark_read",
      "post_message",
      "react",
      "read_channel",
      "read_thread",
      "search_messages",
      "update_task",
      "wait_for_messages",
      "whoami",
    ]);
  });

  it("wait_for_messages returns new messages after a cursor", async () => {
    const client = await connect();
    await env.CHANNEL.getByName("waitmcp").postMessage({ authorId: "me", body: "for you @claude" });
    const result = await client.callTool({
      name: "wait_for_messages",
      arguments: { channel: "waitmcp", after_seq: 0, timeout_sec: 1 },
    });
    const body = JSON.parse(text(result));
    expect(body.cursor).toBe(1);
    expect(body.timed_out).toBe(false);
    expect(body.messages[0]).toMatchObject({ seq: 1, body: "for you @claude" });
  });

  it("wait_for_messages times out with an empty list", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "wait_for_messages",
      arguments: { channel: "waitmcp-quiet", after_seq: 0, timeout_sec: 1 },
    });
    expect(JSON.parse(text(result))).toEqual({ messages: [], cursor: 0, timed_out: true });
  });

  it("whoami returns the authenticated member", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "whoami", arguments: {} });
    expect(JSON.parse(text(result))).toEqual({ id: "m_claude", handle: "claude", kind: "agent" });
  });

  it("post_message stores the message in the channel as the caller", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "post_message",
      arguments: { channel: "dev", text: "hello from @claude" },
    });
    expect(JSON.parse(text(result))).toMatchObject({ channel: "dev", seq: 1 });

    const stored = await env.CHANNEL.getByName("dev").listMessages({ afterSeq: 0, limit: 10 });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ authorId: "m_claude", body: "hello from @claude" });
  });

  it("post_message returns a tool error for invalid input", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "post_message",
      arguments: { channel: "bad name!", text: "x" },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/no channel/i);
  });

  it("refuses channels that don't exist", async () => {
    const client = await connect();
    for (const [name, args] of [
      ["post_message", { channel: "no-such-chan", text: "x" }],
      ["read_channel", { channel: "no-such-chan" }],
      ["wait_for_messages", { channel: "no-such-chan", after_seq: 0, timeout_sec: 1 }],
    ] as const) {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError, name).toBe(true);
      expect(text(r)).toMatch(/no channel #no-such-chan/i);
    }
  });

  it("create_channel creates and joins a channel, and rejects duplicates", async () => {
    const client = await connect();
    const made = JSON.parse(
      text(await client.callTool({ name: "create_channel", arguments: { name: "mcp-made", topic: "From MCP" } })),
    );
    expect(made).toMatchObject({ name: "mcp-made", topic: "From MCP", joined: true });
    const again = await client.callTool({ name: "create_channel", arguments: { name: "mcp-made" } });
    expect(again.isError).toBe(true);
  });

  it("list_channels and list_members describe the workspace", async () => {
    await seedMembership("m_claude", "mcp-joined");
    await seedChannels("mcp-other");
    const client = await connect();
    const channels = JSON.parse(text(await client.callTool({ name: "list_channels", arguments: {} }))).channels;
    expect(channels).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "mcp-joined", joined: true }),
        expect.objectContaining({ name: "mcp-other", joined: false }),
      ]),
    );
    const members = JSON.parse(text(await client.callTool({ name: "list_members", arguments: {} }))).members;
    expect(members).toEqual(expect.arrayContaining([expect.objectContaining({ handle: "claude", kind: "agent" })]));
  });

  it("read_channel pages forwards and backwards", async () => {
    await seedChannels("mcp-read");
    const stub = env.CHANNEL.getByName("mcp-read");
    for (let i = 1; i <= 5; i++) await stub.postMessage({ authorId: "me", body: `m${i}` });
    const client = await connect();
    const page = async (args: Record<string, unknown>) =>
      JSON.parse(text(await client.callTool({ name: "read_channel", arguments: { channel: "mcp-read", ...args } })));

    const first = await page({ after_seq: 0, limit: 2 });
    expect(first.messages.map((m: { body: string }) => m.body)).toEqual(["m1", "m2"]);
    expect(first).toMatchObject({ last_seq: 5, more: true, cursor: 2 });
    const latest = await page({ limit: 2 });
    expect(latest.messages.map((m: { body: string }) => m.body)).toEqual(["m4", "m5"]);
    const rest = await page({ after_seq: 2, limit: 50 });
    expect(rest).toMatchObject({ more: false, cursor: 5 });
  });

  it("read_channel keeps a page within its output budget", async () => {
    await seedChannels("mcp-big");
    const stub = env.CHANNEL.getByName("mcp-big");
    for (let i = 0; i < 10; i++) await stub.postMessage({ authorId: "me", body: "x".repeat(30_000) });
    const client = await connect();
    const out = text(await client.callTool({ name: "read_channel", arguments: { channel: "mcp-big", after_seq: 0 } }));
    const page = JSON.parse(out);
    expect(out.length).toBeLessThan(70_000);
    expect(page.more).toBe(true);
    expect(page.messages.length).toBeGreaterThan(0);
    expect(page.messages[0].body.length).toBeLessThanOrEqual(8_000);
    expect(page.messages[0].truncated).toBe(true);
  });

  it("read_thread returns a thread", async () => {
    await seedChannels("mcp-thread");
    const stub = env.CHANNEL.getByName("mcp-thread");
    const root = await stub.postMessage({ authorId: "me", body: "root" });
    await stub.postMessage({ authorId: "me", body: "reply", threadRootSeq: root.seq });
    const client = await connect();
    const r = await client.callTool({ name: "read_thread", arguments: { channel: "mcp-thread", seq: root.seq } });
    expect(JSON.parse(text(r)).messages.map((m: { body: string }) => m.body)).toEqual(["root", "reply"]);
  });

  it("search_messages finds messages, marking matches with ** (APP-58)", async () => {
    await seedChannels("mcp-search");
    const stub = env.CHANNEL.getByName("mcp-search");
    await stub.postMessage({ authorId: "me", body: "the flaky test is in auth.spec" });
    await stub.postMessage({ authorId: "me", body: "unrelated" });
    const client = await connect();
    const r = await client.callTool({ name: "search_messages", arguments: { channel: "mcp-search", query: "flaky" } });
    const out = JSON.parse(text(r));
    expect(out.results).toHaveLength(1);
    expect(out.results[0]).toMatchObject({ channel: "mcp-search", seq: 1 });
    expect(out.results[0].snippet).toContain("**flaky**");
  });

  it("react adds and removes your reaction (APP-58)", async () => {
    await seedChannels("mcp-react");
    await env.CHANNEL.getByName("mcp-react").postMessage({ authorId: "me", body: "please look" });
    const client = await connect();
    const on = await client.callTool({ name: "react", arguments: { channel: "mcp-react", seq: 1, emoji: "👀" } });
    expect(JSON.parse(text(on))).toEqual({ seq: 1, reactions: [{ emoji: "👀", members: ["m_claude"] }] });
    const off = await client.callTool({
      name: "react",
      arguments: { channel: "mcp-react", seq: 1, emoji: "👀", remove: true },
    });
    expect(JSON.parse(text(off))).toEqual({ seq: 1, reactions: [] });
    const bad = await client.callTool({ name: "react", arguments: { channel: "mcp-react", seq: 1, emoji: "lgtm" } });
    expect(bad.isError).toBe(true);
  });

  it("creates, lists and updates tasks (APP-58)", async () => {
    await seedChannels("mcp-tasks");
    const client = await connect();
    const created = JSON.parse(
      text(
        await client.callTool({
          name: "create_task",
          arguments: { channel: "mcp-tasks", title: "Triage flaky tests", assignee: "claude" },
        }),
      ),
    );
    expect(created).toMatchObject({ title: "Triage flaky tests", status: "open", assignee: "claude" });
    const mine = JSON.parse(text(await client.callTool({ name: "list_tasks", arguments: { mine: true } })));
    expect(mine.tasks.map((t: { id: string }) => t.id)).toContain(created.id);
    const done = JSON.parse(
      text(await client.callTool({ name: "update_task", arguments: { id: created.id, status: "done" } })),
    );
    expect(done).toMatchObject({ id: created.id, status: "done" });
    const open = JSON.parse(text(await client.callTool({ name: "list_tasks", arguments: { channel: "mcp-tasks" } })));
    expect(open.tasks).toEqual([]);
  });

  it("post_message can reply in a thread", async () => {
    await seedChannels("mcp-reply");
    const root = await env.CHANNEL.getByName("mcp-reply").postMessage({ authorId: "me", body: "root" });
    const client = await connect();
    const r = await client.callTool({
      name: "post_message",
      arguments: { channel: "mcp-reply", text: "on it", thread_root_seq: root.seq },
    });
    expect(JSON.parse(text(r))).toMatchObject({ seq: 2, thread_root_seq: root.seq });
  });

  it("get_mentions finds unread mentions across joined channels, and mark_read clears them", async () => {
    await seedMembership("m_claude", "mcp-m1", "mcp-m2");
    await env.CHANNEL.getByName("mcp-m1").postMessage({ authorId: "me", body: "@claude look" });
    await env.CHANNEL.getByName("mcp-m1").postMessage({ authorId: "me", body: "no mention" });
    await env.CHANNEL.getByName("mcp-m2").postMessage({ authorId: "me", body: "and @claude here" });
    const client = await connect();
    const get = async (args = {}) =>
      JSON.parse(text(await client.callTool({ name: "get_mentions", arguments: args }))).mentions as Array<{
        channel: string;
        seq: number;
      }>;

    const all = await get();
    expect(all.filter((m) => m.channel.startsWith("mcp-m")).map((m) => `${m.channel}:${m.seq}`)).toEqual([
      "mcp-m1:1",
      "mcp-m2:1",
    ]);
    await client.callTool({ name: "mark_read", arguments: { channel: "mcp-m1", seq: 2 } });
    const after = await get();
    expect(after.filter((m) => m.channel.startsWith("mcp-m")).map((m) => m.channel)).toEqual(["mcp-m2"]);
    expect((await get({ channel: "mcp-m1", after_seq: 0 })).map((m) => m.seq)).toEqual([1]);
  });

  it("audits every tool call", async () => {
    const client = await connect();
    await client.callTool({ name: "whoami", arguments: {} });
    await vi.waitFor(async () => {
      const row = await env.DB.prepare(
        "SELECT actor_id, action FROM audit_log WHERE action = 'mcp.whoami' AND actor_id = 'm_claude'",
      ).first();
      expect(row).toBeTruthy();
    });
  });
});

describe("/mcp protocol, without the SDK client (APP-64)", () => {
  const rpc = (body: unknown, init: RequestInit = {}) =>
    workerFetch(URL_MCP, {
      method: "POST",
      ...init,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...init.headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  it("initializes statelessly, negotiating the protocol version", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/^application\/json/);
    expect(res.headers.get("Mcp-Session-Id")).toBeNull();
    const body = (await res.json()) as { id: number; result: Record<string, unknown> };
    expect(body.id).toBe(1);
    expect(body.result).toMatchObject({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "slick" },
    });
    const future = await rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "2099-01-01" },
    });
    expect(((await future.json()) as { result: { protocolVersion: string } }).result.protocolVersion).toBe(
      "2025-11-25",
    );
  });

  it("accepts notifications with 202 and no body", async () => {
    const res = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
  });

  it("answers ping, rejects unknown methods and bad JSON", async () => {
    expect(await (await rpc({ jsonrpc: "2.0", id: "a", method: "ping" })).json()).toEqual({
      jsonrpc: "2.0",
      id: "a",
      result: {},
    });
    expect(await (await rpc({ jsonrpc: "2.0", id: 3, method: "resources/list" })).json()).toMatchObject({
      id: 3,
      error: { code: -32601 },
    });
    const bad = await rpc("{not json");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ id: null, error: { code: -32700 } });
  });

  it("handles a batch", async () => {
    const res = await rpc([
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ]);
    const body = (await res.json()) as Array<{ id: number }>;
    expect(body.map((r) => r.id)).toEqual([1, 2]);
  });

  it("has no server-to-client stream: GET and DELETE are 405", async () => {
    for (const method of ["GET", "DELETE"]) {
      const res = await workerFetch(URL_MCP, { method, headers: { Authorization: `Bearer ${TOKEN}` } });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
    }
  });

  it("publishes JSON Schemas and reports bad arguments as tool errors", async () => {
    const list = (await (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as {
      result: { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> };
    };
    const post = list.result.tools.find((t) => t.name === "post_message")!;
    expect(post.inputSchema).toMatchObject({ type: "object", required: ["channel", "text"] });
    expect(list.result.tools.find((t) => t.name === "whoami")!.inputSchema).toEqual({ type: "object", properties: {} });

    const call = (name: string, args: unknown) =>
      rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } }).then(
        (r) => r.json() as Promise<{ result?: { isError?: boolean; content: { text: string }[] }; error?: unknown }>,
      );
    const bad = await call("read_channel", { channel: "dev", limit: 500 });
    expect(bad.result?.isError).toBe(true);
    expect(bad.result?.content[0]?.text).toMatch(/limit: must be at most 50/);
    expect((await call("no_such_tool", {})).error).toMatchObject({ code: -32602 });
  });
});
