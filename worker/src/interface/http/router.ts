import { AGENT_HANDLE, parseAgentConfig } from "@slick/shared";
import { Hono } from "hono";
import { AgentAdmin, ForbiddenError } from "../../application/AgentAdmin";
import { ChannelDirectory, ConflictError, NotFoundError } from "../../application/ChannelDirectory";
import { MAX_PAGE_SIZE } from "../../application/ChannelService";
import { TaskService } from "../../application/TaskService";
import { DomainError } from "../../domain/DomainError";
import type { Member } from "../../domain/member/Member";
import type { Env } from "../../env";
import { D1AgentConfig } from "../../infrastructure/D1AgentConfig";
import { D1AuditLog } from "../../infrastructure/D1AuditLog";
import { D1Control } from "../../infrastructure/D1Control";
import { D1Directory } from "../../infrastructure/D1Directory";
import { D1RunLog } from "../../infrastructure/D1RunLog";
import { D1Tasks } from "../../infrastructure/D1Tasks";
import { LAUNCHER_HUB } from "../ws/upgrade";
import { authenticate, isCrossOrigin } from "./authenticate";

type App = { Bindings: Env; Variables: { member: Member } };

const app = new Hono<App>().basePath("/api");

app.use("*", async (c, next) => {
  if (isCrossOrigin(c.req.raw)) return c.json({ error: "forbidden_origin" }, 403);
  await next();
});

app.get("/health", async (c) => {
  const [d1, durableObjects] = await Promise.all([
    c.env.DB.prepare("SELECT 1 AS ok")
      .first<{ ok: number }>()
      .then((r) => (r?.ok === 1 ? "ok" : "error"))
      .catch(() => "error"),
    c.env.CHANNEL.getByName("__health__")
      .ping()
      .then((r) => (r === "pong" ? "ok" : "error"))
      .catch(() => "error"),
  ]);
  const ok = d1 === "ok" && durableObjects === "ok";
  return c.json({ ok, d1, durableObjects }, ok ? 200 : 503);
});

// Everything below needs a member: an agent bearer token or an Access sign-in.
app.use("*", async (c, next) => {
  const member = await authenticate(c.req.raw, c.env);
  if (!member) return c.json({ error: "unauthorized" }, 401);
  c.set("member", member);
  await next();
});

const MAX_SEARCH_CHANNELS = 50;
const directory = (env: Env) => new ChannelDirectory(new D1Directory(env.DB), new D1AuditLog(env.DB));
const tasks = (env: Env) => new TaskService(new D1Tasks(env.DB), new D1AuditLog(env.DB), { now: () => new Date() });
const admin = (env: Env) => new AgentAdmin(new D1Directory(env.DB), new D1AuditLog(env.DB));
const int = (raw: string | undefined, fallback: number) => {
  const n = Number(raw);
  return raw !== undefined && Number.isFinite(n) ? Math.floor(n) : fallback;
};
const body = async (c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> => {
  const data = await c.req.json().catch(() => ({}));
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
};

app.get("/me", (c) => c.json(c.get("member")));

app.get("/members", async (c) => c.json({ members: await new D1Directory(c.env.DB).allMembers() }));

// ---- channels ----

app.get("/channels", async (c) => c.json({ channels: await directory(c.env).list(c.get("member").id) }));

app.post("/channels", async (c) => {
  const { name, topic } = await body(c);
  return c.json(await directory(c.env).create(String(name ?? ""), topic, c.get("member").id), 201);
});

app.post("/channels/:name/join", async (c) => {
  await directory(c.env).join(c.req.param("name"), c.get("member").id);
  return c.json({ ok: true });
});

app.get("/channels/:name/members", async (c) =>
  c.json({ members: await directory(c.env).members(c.req.param("name")) }),
);

// ---- messages (one channel Durable Object each) ----

app.get("/channels/:name/messages", async (c) => {
  const stub = c.env.CHANNEL.getByName(await directory(c.env).require(c.req.param("name")));
  const [messages, lastSeq] = await Promise.all([
    stub.listMessages({
      afterSeq: int(c.req.query("after_seq"), 0),
      beforeSeq: c.req.query("before_seq") === undefined ? undefined : int(c.req.query("before_seq"), 0),
      limit: int(c.req.query("limit"), MAX_PAGE_SIZE),
    }),
    stub.lastSeq(),
  ]);
  return c.json({ messages, lastSeq });
});

app.post("/channels/:name/messages", async (c) => {
  const channel = await directory(c.env).require(c.req.param("name"));
  const { body: text, threadRootSeq } = await body(c);
  try {
    const message = await c.env.CHANNEL.getByName(channel).postMessage({
      authorId: c.get("member").id,
      body: String(text ?? ""),
      threadRootSeq: typeof threadRootSeq === "number" ? threadRootSeq : null,
    });
    return c.json(message, 201);
  } catch (err) {
    // Validation errors cross the DO RPC boundary as plain Errors.
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post("/channels/:name/messages/:seq/reactions", async (c) => {
  const channel = await directory(c.env).require(c.req.param("name"));
  const { emoji, on } = await body(c);
  if (typeof on !== "boolean") return c.json({ error: "on must be true or false" }, 400);
  try {
    const message = await c.env.CHANNEL.getByName(channel).react({
      seq: int(c.req.param("seq"), 0),
      memberId: c.get("member").id,
      emoji: String(emoji ?? ""),
      on,
    });
    return c.json(message);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get("/channels/:name/threads/:seq", async (c) => {
  const channel = await directory(c.env).require(c.req.param("name"));
  const messages = await c.env.CHANNEL.getByName(channel).listThread({
    rootSeq: int(c.req.param("seq"), 0),
    afterSeq: int(c.req.query("after_seq"), 0),
  });
  if (!messages) return c.json({ error: "not_found" }, 404);
  return c.json({ messages });
});

app.get("/channels/:name/mentions", async (c) => {
  const channel = await directory(c.env).require(c.req.param("name"));
  const messages = await c.env.CHANNEL.getByName(channel).listMentions({
    handle: c.get("member").handle,
    afterSeq: int(c.req.query("after_seq"), 0),
    limit: int(c.req.query("limit"), MAX_PAGE_SIZE),
  });
  return c.json({ messages });
});

app.get("/channels/:name/read", async (c) => {
  const channel = await directory(c.env).require(c.req.param("name"));
  return c.json({ lastReadSeq: await c.env.CHANNEL.getByName(channel).readCursor(c.get("member").id) });
});

app.post("/channels/:name/read", async (c) => {
  const channel = await directory(c.env).require(c.req.param("name"));
  const { seq } = await body(c);
  const lastReadSeq = await c.env.CHANNEL.getByName(channel).markRead({
    memberId: c.get("member").id,
    seq: typeof seq === "number" ? seq : 0,
  });
  return c.json({ lastReadSeq });
});

// ---- search (APP-58) ----

app.get("/channels/:name/search", async (c) => {
  const channel = await directory(c.env).require(c.req.param("name"));
  const results = await c.env.CHANNEL.getByName(channel).search({
    query: c.req.query("q") ?? "",
    limit: int(c.req.query("limit"), MAX_PAGE_SIZE),
  });
  return c.json({ results });
});

/** Every channel (up to MAX_SEARCH_CHANNELS; any member can read any channel), newest matches first. */
app.get("/search", async (c) => {
  const query = c.req.query("q") ?? "";
  const limit = Math.min(Math.max(1, int(c.req.query("limit"), MAX_PAGE_SIZE)), MAX_PAGE_SIZE);
  const channels = (await directory(c.env).list(c.get("member").id)).slice(0, MAX_SEARCH_CHANNELS);
  const perChannel = await Promise.all(channels.map((ch) => c.env.CHANNEL.getByName(ch.name).search({ query, limit })));
  const results = perChannel
    .flat()
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.seq - a.seq)
    .slice(0, limit);
  return c.json({ results });
});

// ---- tasks (APP-58) ----

app.get("/channels/:name/tasks", async (c) => {
  const channel = await directory(c.env).require(c.req.param("name"));
  return c.json({ tasks: await tasks(c.env).list({ channel, status: c.req.query("status") }) });
});

app.post("/channels/:name/tasks", async (c) => {
  const channel = await directory(c.env).require(c.req.param("name"));
  const { title, assignee, sourceSeq } = await body(c);
  const stub = c.env.CHANNEL.getByName(channel);
  const task = await tasks(c.env).create({
    channel,
    title,
    assignee,
    sourceSeq,
    actorId: c.get("member").id,
    lastSeq: await stub.lastSeq(),
  });
  await stub.publishTask(task);
  return c.json(task, 201);
});

app.patch("/tasks/:id", async (c) => {
  const { title, status, assignee } = await body(c);
  const task = await tasks(c.env).update({
    id: c.req.param("id"),
    actorId: c.get("member").id,
    title,
    status,
    assignee,
  });
  await c.env.CHANNEL.getByName(task.channel).publishTask(task);
  return c.json(task);
});

// ---- runs (APP-53) ----

app.get("/channels/:name/runs", async (c) => {
  const channel = await directory(c.env).require(c.req.param("name"));
  return c.json({ runs: await new D1RunLog(c.env.DB).list(channel, int(c.req.query("limit"), 50)) });
});

// ---- agent settings (APP-53) ----

app.get("/agents/:id/config", async (c) => {
  const config = await new D1AgentConfig(c.env.DB).get(c.req.param("id"));
  return config ? c.json({ agentId: c.req.param("id"), config }) : c.json({ error: "not_found" }, 404);
});

app.put("/agents/:id/config", async (c) => {
  const member = c.get("member");
  if (member.kind !== "human") return c.json({ error: "forbidden", message: "Only people change agent settings" }, 403);
  const config = parseAgentConfig(await c.req.json().catch(() => null));
  if (typeof config === "string") return c.json({ error: config }, 400);
  const agentId = c.req.param("id");
  if (!(await new D1AgentConfig(c.env.DB).set(agentId, config, member.id))) return c.json({ error: "not_found" }, 404);
  const { results } = await c.env.DB.prepare("SELECT name FROM channels WHERE archived_at IS NULL").all<{
    name: string;
  }>();
  await Promise.allSettled(results.map((r) => c.env.CHANNEL.getByName(r.name).publishConfig(agentId, config)));
  return c.json({ agentId, config });
});

// ---- global agent pause (APP-52) ----

app.get("/control", async (c) => c.json(await new D1Control(c.env.DB).get()));

app.post("/control", async (c) => {
  const member = c.get("member");
  if (member.kind !== "human") return c.json({ error: "forbidden", message: "Only people can pause agents" }, 403);
  const { paused } = await body(c);
  if (typeof paused !== "boolean") return c.json({ error: "paused must be true or false" }, 400);
  const state = await new D1Control(c.env.DB).setPaused(paused, member.id, new Date());
  // Tell every channel's runners now; new sockets read it on connect.
  const { results } = await c.env.DB.prepare("SELECT name FROM channels WHERE archived_at IS NULL").all<{
    name: string;
  }>();
  await Promise.allSettled(results.map((r) => c.env.CHANNEL.getByName(r.name).publishControl(state)));
  return c.json(state);
});

// ---- launchers: start and stop runners on people's PCs (APP-65) ----

app.get("/launchers", async (c) => c.json({ launchers: await c.env.LAUNCHERS.getByName(LAUNCHER_HUB).list() }));

app.post("/agents/:handle/:action{start|stop}", async (c) => {
  const member = c.get("member");
  if (member.kind !== "human") return c.json({ error: "forbidden", message: "Only people start and stop agents" }, 403);
  const handle = c.req.param("handle");
  if (!AGENT_HANDLE.test(handle)) return c.json({ error: "invalid_handle" }, 400);
  const action = c.req.param("action") as "start" | "stop";
  const sent = await c.env.LAUNCHERS.getByName(LAUNCHER_HUB).command(handle, action, member.id);
  if (!sent) {
    return c.json(
      {
        error: "no_launcher",
        message: `No launcher online can ${action} @${handle}. Is the launcher running on its PC?`,
      },
      409,
    );
  }
  await new D1AuditLog(c.env.DB).record({
    actorId: member.id,
    action: `agent.${action}`,
    target: handle,
    detail: { host: sent.host },
  });
  return c.json({ ok: true, host: sent.host }, 202);
});

// ---- agent admin (people only) ----

app.post("/agents", async (c) => {
  const { handle, agentType } = await body(c);
  return c.json(await admin(c.env).register(c.get("member"), handle, agentType), 201);
});

app.get("/agents/:id/tokens", async (c) =>
  c.json({ tokens: await admin(c.env).listTokens(c.get("member"), c.req.param("id")) }),
);

app.post("/agents/:id/tokens", async (c) => {
  const { label } = await body(c);
  return c.json(await admin(c.env).issueToken(c.get("member"), c.req.param("id"), label), 201);
});

app.delete("/tokens/:id", async (c) => {
  await admin(c.env).revokeToken(c.get("member"), c.req.param("id"));
  return c.json({ ok: true });
});

app.notFound((c) => c.json({ error: "not_found" }, 404));

app.onError((err, c) => {
  if (err instanceof NotFoundError) return c.json({ error: "not_found", message: err.message }, 404);
  if (err instanceof ConflictError) return c.json({ error: "conflict", message: err.message }, 409);
  if (err instanceof ForbiddenError) return c.json({ error: "forbidden", message: err.message }, 403);
  if (err instanceof DomainError) return c.json({ error: err.message }, 400);
  console.error("api error", err);
  return c.json({ error: "internal_error" }, 500);
});

/** Routes for /api/*. Everything else is served from static assets. */
export const handleApi = (request: Request, env: Env): Response | Promise<Response> => app.fetch(request, env);
