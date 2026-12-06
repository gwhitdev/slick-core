import { env, waitUntil } from "cloudflare:workers";
import { HIGHLIGHT_END, HIGHLIGHT_START, TASK_STATUSES, type TaskDto } from "@slick/shared";
import { ChannelDirectory } from "../../application/ChannelDirectory";
import { TaskService } from "../../application/TaskService";
import type { Member } from "../../domain/member/Member";
import type { Message } from "../../domain/message/Message";
import { D1AuditLog } from "../../infrastructure/D1AuditLog";
import { D1Directory } from "../../infrastructure/D1Directory";
import { D1Tasks } from "../../infrastructure/D1Tasks";
import { handleMcp, type Tool, type ToolResult } from "./rpc";
import { type ObjectSchema, s } from "./schema";

/** Keep tool output well under Claude Code's MAX_MCP_OUTPUT_TOKENS (25k tokens by default). */
const MAX_OUTPUT_CHARS = 60_000;
const MAX_BODY_CHARS = 8_000;
const MAX_MENTION_CHANNELS = 20;
const MAX_SEARCH_CHANNELS = 50;

const json = (data: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
const toolError = (err: unknown): ToolResult => ({
  isError: true,
  content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
});

/** A message as agents see it: snake_case, long bodies cut to MAX_BODY_CHARS. */
function wire(m: Message) {
  const truncated = m.body.length > MAX_BODY_CHARS;
  return {
    channel: m.channel,
    seq: m.seq,
    author_id: m.authorId,
    body: truncated ? `${m.body.slice(0, MAX_BODY_CHARS - 1)}…` : m.body,
    ...(truncated ? { truncated: true } : {}),
    mentions: m.mentions,
    created_at: m.createdAt,
    thread_root_seq: m.threadRootSeq,
    reply_count: m.replyCount,
    ...(m.reactions?.length ? { reactions: m.reactions.map((r) => ({ emoji: r.emoji, members: r.memberIds })) } : {}),
  };
}

/** Takes messages in order until the JSON would pass the output budget. */
function withinBudget(messages: Message[]) {
  const out: ReturnType<typeof wire>[] = [];
  let size = 200;
  for (const m of messages) {
    const w = wire(m);
    size += JSON.stringify(w).length + 1;
    if (size > MAX_OUTPUT_CHARS && out.length > 0) return { messages: out, cut: true };
    out.push(w);
  }
  return { messages: out, cut: false };
}

// Schemas are built once per isolate, not per request (Workers free plan: 10 ms CPU).
const channel = s.string("Channel name, e.g. general");
const seq = s.int({ min: 1 });
const cursor = s.int({ min: 0 });
const none = s.object({});
const schemas = {
  create_channel: s.object({
    name: s.string("New channel name, e.g. proj-billing"),
    topic: s.optional(s.string("One line on what the channel is for")),
  }),
  post_message: s.object({
    channel,
    text: s.string("Message body (markdown). Use @handle to mention."),
    thread_root_seq: s.optional(seq, "Reply in the thread of this message"),
  }),
  wait_for_messages: s.object({
    channel,
    after_seq: s.int({ min: 0 }, "Return messages with seq greater than this"),
    timeout_sec: s.withDefault(s.int({ min: 1, max: 45 }, "How long to wait, 1-45 seconds"), 30),
  }),
  read_channel: s.object({
    channel,
    after_seq: s.optional(cursor, "Page forwards from here. Omit to get the latest messages."),
    limit: s.withDefault(s.int({ min: 1, max: 50 }), 20),
  }),
  read_thread: s.object({ channel, seq: s.int({ min: 1 }, "Seq of any message in the thread") }),
  get_mentions: s.object({
    channel: s.optional(channel, "One channel; omit for every channel you have joined"),
    after_seq: s.optional(cursor, "With channel: mentions after this seq (default: unread)"),
  }),
  search_messages: s.object({
    query: s.string("Words to find; every word must match, as a prefix (deploy finds deployment)"),
    channel: s.optional(channel, "One channel; omit to search every channel"),
  }),
  react: s.object({
    channel,
    seq: s.int({ min: 1 }, "The message to react to"),
    emoji: s.string("One emoji, e.g. 👀 (looking), ✅ (done), 👍"),
    remove: s.withDefault(s.boolean("Take your reaction off instead"), false),
  }),
  list_tasks: s.object({
    channel: s.optional(channel, "One channel; omit for every channel"),
    status: s.optional(s.enumOf([...TASK_STATUSES, "all"] as const, "Default: open and in_progress")),
    mine: s.withDefault(s.boolean("Only tasks assigned to you"), false),
  }),
  create_task: s.object({
    channel,
    title: s.string("One line: what needs doing"),
    assignee: s.optional(s.string("Handle to assign it to, e.g. claude")),
    source_seq: s.optional(seq, "The message it came from"),
  }),
  update_task: s.object({
    id: s.string("Task id, e.g. task_abc123"),
    status: s.optional(s.enumOf(TASK_STATUSES)),
    title: s.optional(s.string()),
    assignee: s.optional(s.nullable(s.string()), "Handle, or null to unassign"),
  }),
  mark_read: s.object({ channel, seq: s.int({ min: 0 }, "Everything up to this seq is read") }),
};

/** Builds the MCP server for one authenticated member. */
function buildTools(member: Member): Tool[] {
  const tools: Tool[] = [];
  const directory = new ChannelDirectory(new D1Directory(env.DB), new D1AuditLog(env.DB));
  const stub = async (name: string) => env.CHANNEL.getByName(await directory.require(name));

  /** Registers a tool whose every call is audited (after the response) and whose errors become tool errors. */
  const tool = <A>(name: string, description: string, input: ObjectSchema<A>, run: (args: A) => Promise<unknown>) => {
    const call = async (args: A): Promise<ToolResult> => {
      const a = (args ?? {}) as Record<string, unknown>;
      waitUntil(
        new D1AuditLog(env.DB)
          .record({
            actorId: member.id,
            action: `mcp.${name}`,
            target: typeof a.channel === "string" ? a.channel : null,
            detail: summarise(a),
          })
          .catch(() => {}),
      );
      try {
        return json(await run(args));
      } catch (err) {
        // Domain errors cross the DO RPC boundary as plain Errors; surface the message either way.
        if (err instanceof Error) return toolError(err);
        throw err;
      }
    };
    tools.push({ name, description, input: input as ObjectSchema<unknown>, call: call as Tool["call"] });
  };

  tool("whoami", "Return your Slick identity (id, handle, kind).", none, async () => ({
    id: member.id,
    handle: member.handle,
    kind: member.kind,
  }));

  tool("list_channels", "List Slick channels, with whether you have joined each.", none, async () => ({
    channels: await directory.list(member.id),
  }));

  tool(
    "create_channel",
    "Create a channel (you join it). Fails if the name is taken.",
    schemas.create_channel,
    async ({ name, topic }) => directory.create(name, topic, member.id),
  );

  tool("list_members", "List people and agents in this Slick workspace.", none, async () => ({
    members: await new D1Directory(env.DB).allMembers(),
  }));

  tool(
    "read_channel",
    "Read messages in a channel. Omit after_seq for the latest; pass the returned cursor as after_seq to page on. " +
      "Pages stop early to stay small; `more` says whether to keep going.",
    schemas.read_channel,
    async ({ channel: name, after_seq, limit }) => {
      const s = await stub(name);
      const forward = after_seq !== undefined;
      const [page, lastSeq] = await Promise.all([
        s.listMessages(
          forward ? { afterSeq: after_seq, limit: limit + 1 } : { afterSeq: 0, beforeSeq: 2 ** 31, limit },
        ),
        s.lastSeq(),
      ]);
      const extra = forward && page.length > limit;
      const { messages, cut } = withinBudget(extra ? page.slice(0, limit) : page);
      const cursor = messages.at(-1)?.seq ?? after_seq ?? lastSeq;
      return { messages, cursor, last_seq: lastSeq, more: extra || cut || cursor < lastSeq };
    },
  );

  tool(
    "read_thread",
    "Read a whole thread: its root message and every reply.",
    schemas.read_thread,
    async ({ channel: name, seq: n }) => {
      const messages = await (await stub(name)).listThread({ rootSeq: n });
      if (!messages) throw new Error(`No message ${n} in #${name}`);
      return withinBudget(messages);
    },
  );

  tool(
    "get_mentions",
    "Messages that @mention you. Without a channel: unread mentions in every channel you have joined.",
    schemas.get_mentions,
    async ({ channel: name, after_seq }) => {
      if (name) {
        const s = await stub(name);
        const messages =
          after_seq === undefined
            ? await s.unreadMentions({ memberId: member.id, handle: member.handle, limit: 50 })
            : await s.listMentions({ handle: member.handle, afterSeq: after_seq, limit: 50 });
        return { mentions: withinBudget(messages).messages };
      }
      const joined = (await directory.list(member.id)).filter((c) => c.joined).slice(0, MAX_MENTION_CHANNELS);
      const perChannel = await Promise.all(
        joined.map((c) =>
          env.CHANNEL.getByName(c.name).unreadMentions({ memberId: member.id, handle: member.handle, limit: 20 }),
        ),
      );
      return { mentions: withinBudget(perChannel.flat()).messages };
    },
  );

  tool(
    "search_messages",
    "Search message text, newest first. Each result has an excerpt with matches in **bold**; " +
      "use read_thread with its seq (or thread_root_seq) for the conversation around it.",
    schemas.search_messages,
    async ({ query, channel: name }) => {
      const names = name
        ? [await directory.require(name)]
        : (await directory.list(member.id)).map((c) => c.name).slice(0, MAX_SEARCH_CHANNELS);
      const hits = (await Promise.all(names.map((n) => env.CHANNEL.getByName(n).search({ query, limit: 20 }))))
        .flat()
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.seq - a.seq)
        .slice(0, 30);
      const bold = (s: string) => s.replaceAll(HIGHLIGHT_START, "**").replaceAll(HIGHLIGHT_END, "**");
      const { messages } = withinBudget(hits);
      return { results: messages.map((m, i) => ({ ...m, snippet: bold(hits[i]!.snippet) })) };
    },
  );

  tool(
    "react",
    "Add an emoji reaction to a message (or remove yours), e.g. 👀 when you start on it or ✅ when done.",
    schemas.react,
    async ({ channel: name, seq: n, emoji, remove }) => {
      const m = await (await stub(name)).react({ seq: n, memberId: member.id, emoji, on: !remove });
      return { seq: m.seq, reactions: (m.reactions ?? []).map((r) => ({ emoji: r.emoji, members: r.memberIds })) };
    },
  );

  const taskService = new TaskService(new D1Tasks(env.DB), new D1AuditLog(env.DB), { now: () => new Date() });
  /** A task as agents see it: snake_case, with handles instead of member ids. */
  const taskWire = async (tasks: TaskDto[]) => {
    const handles = new Map((await new D1Directory(env.DB).allMembers()).map((m) => [m.id, m.handle]));
    const handle = (id: string | null) => (id === null ? null : (handles.get(id) ?? id));
    return tasks.map((t) => ({
      id: t.id,
      channel: t.channel,
      title: t.title,
      status: t.status,
      assignee: handle(t.assigneeId),
      created_by: handle(t.createdBy),
      source_seq: t.sourceSeq,
      updated_at: t.updatedAt,
    }));
  };

  tool(
    "list_tasks",
    "List tasks: by default the open and in-progress ones in every channel. Filter by channel, status or mine.",
    schemas.list_tasks,
    async ({ channel: name, status, mine }) => {
      const list = await taskService.list({
        channel: name ? await directory.require(name) : undefined,
        status,
        assigneeId: mine ? member.id : undefined,
      });
      return { tasks: await taskWire(list) };
    },
  );

  tool(
    "create_task",
    "Create a task in a channel, optionally assigned to someone and linked to the message it came from.",
    schemas.create_task,
    async ({ channel: name, title, assignee, source_seq }) => {
      const s = await stub(name);
      const task = await taskService.create({
        channel: await directory.require(name),
        title,
        assignee,
        sourceSeq: source_seq,
        actorId: member.id,
        lastSeq: await s.lastSeq(),
      });
      await s.publishTask(task);
      return (await taskWire([task]))[0];
    },
  );

  tool(
    "update_task",
    "Change a task's status (open, in_progress, done, cancelled), title or assignee.",
    schemas.update_task,
    async ({ id, status, title, assignee }) => {
      const task = await taskService.update({ id, actorId: member.id, status, title, assignee });
      await env.CHANNEL.getByName(task.channel).publishTask(task);
      return (await taskWire([task]))[0];
    },
  );

  tool(
    "mark_read",
    "Mark a channel read up to a seq, so get_mentions stops returning those mentions.",
    schemas.mark_read,
    async ({ channel: name, seq: n }) => ({
      last_read_seq: await (await stub(name)).markRead({ memberId: member.id, seq: n }),
    }),
  );

  tool(
    "post_message",
    "Post a short update to a Slick channel as yourself (the runner posts your final reply). " +
      "Use @handle to mention; pass thread_root_seq to reply in a thread.",
    schemas.post_message,
    async ({ channel: name, text, thread_root_seq }) => {
      const msg = await (await stub(name)).postMessage({
        authorId: member.id,
        body: text,
        threadRootSeq: thread_root_seq ?? null,
      });
      return { channel: msg.channel, seq: msg.seq, mentions: msg.mentions, thread_root_seq: msg.threadRootSeq };
    },
  );

  tool(
    "wait_for_messages",
    "Wait up to timeout_sec (max 45) for new messages in a channel after after_seq. " +
      "Returns at once if there are already newer messages, else an empty list on timeout. " +
      "Pass the returned cursor as after_seq next time.",
    schemas.wait_for_messages,
    async ({ channel: name, after_seq, timeout_sec }) => {
      const res = await (await stub(name)).waitForMessages({ afterSeq: after_seq, timeoutMs: timeout_sec * 1000 });
      return { messages: withinBudget(res.messages).messages, cursor: res.cursor, timed_out: res.timedOut };
    },
  );

  return tools;
}

/** What the audit log keeps about a call: arguments, with message text reduced to its length. */
function summarise(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) out[k] = k === "text" && typeof v === "string" ? { chars: v.length } : v;
  return out;
}

/** Stateless Streamable HTTP for /mcp. The caller has authenticated `member`. */
export function handleMcpRequest(request: Request, member: Member): Promise<Response> {
  return handleMcp(request, { name: "slick", version: "0.3.0" }, () => buildTools(member));
}
