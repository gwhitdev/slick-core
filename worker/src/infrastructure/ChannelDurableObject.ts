import { DurableObject } from "cloudflare:workers";
import {
  type AgentConfig,
  type ContextFrame,
  type ControlFrame,
  FINAL_RUN_STATUSES,
  type LauncherInfo,
  type MemberInfo,
  PING,
  PONG,
  type PresenceMember,
  parseClientFrame,
  type RunEvent,
  type ServerFrame,
  type TaskDto,
} from "@slick/shared";
import {
  ChannelService,
  type ListMentionsQuery,
  type ListMessagesQuery,
  type ListThreadQuery,
  MAX_PAGE_SIZE,
  MAX_WAIT_MS,
  type MarkReadCommand,
  type PostMessageCommand,
  type ReactCommand,
  type SearchQueryInput,
  type WaitForMessagesQuery,
  type WaitForMessagesResult,
} from "../application/ChannelService";
import { DomainError } from "../domain/DomainError";
import type { Message, SearchHit } from "../domain/message/Message";
import type { Env } from "../env";
import { MEMBER_HANDLE_HEADER, MEMBER_ID_HEADER, MEMBER_KIND_HEADER, RUNNER_HEADER } from "../interface/ws/upgrade";
import { D1AgentConfig } from "./D1AgentConfig";
import { D1ApprovalLog } from "./D1ApprovalLog";
import { D1AuditLog } from "./D1AuditLog";
import { D1Control } from "./D1Control";
import { D1RunLog } from "./D1RunLog";
import { SqliteChannelMessageRepository } from "./SqliteChannelMessageRepository";

const systemClock = { now: () => new Date() };
/** Latest thread replies and earlier top-level messages sent as run context. */
const CONTEXT_REPLIES = 60;
const CONTEXT_BEFORE = 10;

interface SocketAttachment {
  memberId: string;
  handle: string;
  /** Missing on sockets accepted before kinds were recorded; treated as not an agent. */
  kind?: "human" | "agent";
  /** Runner instance id (X-Slick-Runner), for one-runner-per-agent. */
  runner?: string;
}

/** Close code telling a runner another runner for the same agent took over. */
export const REPLACED_BY_ANOTHER_RUNNER = 4009;

/**
 * One instance per channel (addressed by channel name).
 * Single-threaded per channel, so seq assignment needs no extra locking.
 *
 * WebSockets use the hibernation API: the object can be evicted from memory
 * while sockets stay open, and is rebuilt (constructor runs again) when the
 * next frame arrives. `instance` changes when that happens.
 */
export class ChannelDurableObject extends DurableObject<Env> {
  private readonly service: ChannelService;
  private readonly channel: string;
  private readonly instance = crypto.randomUUID();
  private readonly startedAt = new Date().toISOString();
  /** Last stored status per `agent:run`, so detail-only progress skips D1. */
  private readonly runStatus = new Map<string, string>();
  /** Run and approval writes go one after another, so D1 awaits can't reorder them. */
  private writes: Promise<unknown> = Promise.resolve();
  /** Pending wait_for_messages calls; an open RPC keeps the object in memory. */
  private readonly waiters = new Set<() => void>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.channel = ctx.id.name ?? "unnamed";
    const repo = new SqliteChannelMessageRepository(ctx.storage.sql, this.channel);
    this.service = new ChannelService(this.channel, repo, systemClock);
    // Keep-alives are answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  // ---- RPC ----

  async postMessage(cmd: PostMessageCommand): Promise<Message> {
    const message = this.service.postMessage(cmd);
    this.broadcast({ type: "message.created", message });
    if (message.threadRootSeq !== null) {
      const root = this.service.getMessage(message.threadRootSeq);
      if (root) this.broadcast({ type: "message.updated", message: root });
    }
    for (const wake of this.waiters) wake();
    return message;
  }

  /** Adds or removes an emoji reaction and broadcasts the updated message. */
  async react(cmd: ReactCommand): Promise<Message> {
    const message = this.service.react(cmd);
    this.broadcast({ type: "message.updated", message });
    return message;
  }

  /** Pushes an agent's changed settings to the channel (its runner applies them). */
  async publishConfig(agentId: string, config: AgentConfig): Promise<void> {
    this.broadcast({ type: "agent.config", agentId, config });
  }

  /** Tells everyone in the channel a task was created or changed (APP-58). */
  async publishTask(task: TaskDto): Promise<void> {
    this.broadcast({ type: "task.updated", task });
  }

  /** Pushes the global agent pause to every socket in the channel. */
  async publishControl(state: ControlFrame): Promise<void> {
    this.broadcast(state);
  }

  /** Which launchers are online and what they can start (APP-65). */
  async publishLaunchers(launchers: LauncherInfo[]): Promise<void> {
    this.broadcast({ type: "launchers", launchers });
  }

  /** Tells everyone in the channel how an agent run is going. */
  async publishRun(run: RunEvent): Promise<void> {
    this.broadcast({ type: "run.updated", run });
  }

  /**
   * Long-poll: returns messages after `afterSeq` as soon as there are any, or
   * an empty list after `timeoutMs` (capped at MAX_WAIT_MS). Waiting is I/O,
   * not CPU, so it stays inside the free-tier CPU limit.
   */
  async waitForMessages(query: WaitForMessagesQuery): Promise<WaitForMessagesResult> {
    const afterSeq = Math.max(0, Math.floor(query.afterSeq));
    const timeoutMs = Math.min(Math.max(0, query.timeoutMs), MAX_WAIT_MS);
    const read = (): WaitForMessagesResult => {
      const messages = this.service.listMessages({ afterSeq, limit: MAX_PAGE_SIZE });
      return { messages, cursor: messages.at(-1)?.seq ?? afterSeq, timedOut: false };
    };

    const now = read();
    if (now.messages.length > 0 || timeoutMs === 0) return { ...now, timedOut: now.messages.length === 0 };

    const arrived = await new Promise<boolean>((resolve) => {
      const wake = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      const done = (value: boolean) => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        resolve(value);
      };
      this.waiters.add(wake);
    });
    return arrived ? read() : { messages: [], cursor: afterSeq, timedOut: true };
  }

  async listMessages(query: ListMessagesQuery): Promise<Message[]> {
    return this.service.listMessages(query);
  }

  /** The thread's messages, or null if the root doesn't exist. */
  async listThread(query: ListThreadQuery): Promise<Message[] | null> {
    try {
      return this.service.listThread(query);
    } catch (err) {
      if (err instanceof DomainError) return null;
      throw err;
    }
  }

  async lastSeq(): Promise<number> {
    return this.service.lastSeq();
  }

  async listMentions(query: ListMentionsQuery): Promise<Message[]> {
    return this.service.listMentions(query);
  }

  async search(query: SearchQueryInput): Promise<SearchHit[]> {
    return this.service.search(query);
  }

  /** Mentions of a handle after the member's read cursor, in one call. */
  async unreadMentions(query: { memberId: string; handle: string; limit: number }): Promise<Message[]> {
    return this.service.listMentions({
      handle: query.handle,
      afterSeq: this.service.readCursor(query.memberId),
      limit: query.limit,
    });
  }

  async readCursor(memberId: string): Promise<number> {
    return this.service.readCursor(memberId);
  }

  async markRead(cmd: MarkReadCommand): Promise<number> {
    return this.service.markRead(cmd);
  }

  /** The thread (root plus latest replies), what came just before it, and who wrote it all. */
  async context(threadRootSeq: number): Promise<ContextFrame> {
    const root = this.service.getMessage(threadRootSeq);
    if (!root || root.threadRootSeq !== null) {
      return { type: "context", threadRootSeq, thread: [], replyCount: 0, before: [], members: [] };
    }
    const replies: Message[] = [];
    let after = root.seq;
    for (;;) {
      const page = this.service.listThread({ rootSeq: root.seq, afterSeq: after, limit: MAX_PAGE_SIZE });
      replies.push(...page);
      if (page.length < MAX_PAGE_SIZE) break;
      after = page.at(-1)!.seq;
      if (replies.length > CONTEXT_REPLIES * 4) replies.splice(0, replies.length - CONTEXT_REPLIES);
    }
    const thread = [root, ...replies.slice(-CONTEXT_REPLIES)];
    const before = this.service
      .listMessages({ afterSeq: 0, beforeSeq: root.seq, limit: MAX_PAGE_SIZE })
      .filter((m) => m.threadRootSeq === null)
      .slice(-CONTEXT_BEFORE);
    // Authors, plus agents connected here: an agent can hand off to one that hasn't spoken yet (APP-56).
    const connectedAgents = this.ctx
      .getWebSockets()
      .map((ws) => ws.deserializeAttachment() as SocketAttachment)
      .filter((a) => a.kind === "agent")
      .map((a) => a.memberId);
    const ids = [...new Set([...thread, ...before].map((m) => m.authorId).concat(connectedAgents))];
    const members = ids.length
      ? (
          await this.env.DB.prepare(
            `SELECT id, handle, kind FROM members WHERE id IN (${ids.map(() => "?").join(",")})`,
          )
            .bind(...ids)
            .all<MemberInfo>()
        ).results
      : [];
    return { type: "context", threadRootSeq, thread, replyCount: root.replyCount, before, members };
  }

  async ping(): Promise<"pong"> {
    return "pong";
  }

  // ---- WebSockets ----

  /** Accepts an upgrade the Worker has already authenticated. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket upgrade", { status: 426 });
    }
    const memberId = request.headers.get(MEMBER_ID_HEADER);
    const handle = request.headers.get(MEMBER_HANDLE_HEADER);
    if (!memberId || !handle) return new Response("unauthenticated", { status: 401 });
    const kind = request.headers.get(MEMBER_KIND_HEADER) === "agent" ? "agent" : "human";
    const runner = kind === "agent" ? (request.headers.get(RUNNER_HEADER)?.slice(0, 100) ?? undefined) : undefined;

    // One runner per agent: a different runner connecting replaces the older one.
    if (runner) {
      for (const other of this.ctx.getWebSockets(memberId)) {
        const att = other.deserializeAttachment() as SocketAttachment;
        if (att.runner && att.runner !== runner) {
          try {
            other.close(REPLACED_BY_ANOTHER_RUNNER, "replaced by another runner for this agent");
          } catch {
            // Already closing.
          }
        }
      }
    }

    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, [memberId]);
    server.serializeAttachment({ memberId, handle, kind, ...(runner ? { runner } : {}) } satisfies SocketAttachment);
    this.send(server, {
      type: "ready",
      channel: this.channel,
      member: { id: memberId, handle },
      lastSeq: this.service.lastSeq(),
      instance: this.instance,
    });
    this.broadcastPresence();
    this.ctx.waitUntil(
      Promise.all([
        new D1Control(this.env.DB).get(),
        new D1ApprovalLog(this.env.DB).recent(this.channel),
        new D1RunLog(this.env.DB).active(this.channel),
        kind === "agent" ? new D1AgentConfig(this.env.DB).get(memberId) : Promise.resolve(null),
      ])
        .then(([control, approvals, runs, config]) => {
          this.send(server, control);
          if (config) this.send(server, { type: "agent.config", agentId: memberId, config });
          this.send(server, { type: "runs", runs });
          this.send(server, { type: "approvals", approvals });
        })
        .catch((err) => console.error("on-connect state failed", err)),
    );
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const frame = parseClientFrame(raw);
    if ("error" in frame) return this.send(ws, { type: "error", error: frame.error });

    const { memberId, handle, kind } = ws.deserializeAttachment() as SocketAttachment;
    try {
      switch (frame.type) {
        case "post": {
          const message = await this.postMessage({
            authorId: memberId,
            body: frame.body,
            threadRootSeq: frame.threadRootSeq ?? null,
          });
          return this.send(ws, { type: "posted", seq: message.seq });
        }
        case "read":
          return this.send(ws, { type: "read", lastReadSeq: this.service.markRead({ memberId, seq: frame.seq }) });
        case "resume": {
          const messages = this.service.listMessages({ afterSeq: frame.afterSeq, limit: MAX_PAGE_SIZE });
          return this.send(ws, { type: "backlog", messages, more: messages.length === MAX_PAGE_SIZE });
        }
        case "run": {
          if (kind !== "agent") return this.send(ws, { type: "error", error: "Only agents report runs" });
          const r = frame.run;
          const cacheKey = `${memberId}:${r.id}`;
          // Progress lines only change the detail: broadcast them, but skip the D1 write.
          const detailOnly =
            this.runStatus.get(cacheKey) === r.status &&
            r.sessionId === undefined &&
            r.costUsd === undefined &&
            r.error === undefined;
          if (detailOnly) {
            return this.broadcast({
              type: "run.updated",
              run: {
                id: r.id,
                agentId: memberId,
                status: r.status,
                triggerSeq: r.triggerSeq,
                threadRootSeq: r.threadRootSeq,
                harness: r.harness,
                updatedAt: systemClock.now().toISOString(),
                ...(r.detail !== undefined ? { detail: r.detail } : {}),
              },
            });
          }
          const event = await this.serial(() =>
            new D1RunLog(this.env.DB).record(this.channel, memberId, r, systemClock.now()),
          );
          if (!event) {
            return this.send(ws, { type: "error", error: `Run ${r.id} is finished or not yours` });
          }
          if (FINAL_RUN_STATUSES.includes(r.status)) this.runStatus.delete(cacheKey);
          else this.runStatus.set(cacheKey, r.status);
          return this.broadcast({ type: "run.updated", run: event });
        }
        case "run.cancel": {
          if (kind !== "human") return this.send(ws, { type: "error", error: "Only people can stop runs" });
          const run = await new D1RunLog(this.env.DB).get(frame.runId);
          if (
            !run ||
            (await this.runChannel(frame.runId)) !== this.channel ||
            FINAL_RUN_STATUSES.includes(run.status)
          ) {
            return this.send(ws, { type: "error", error: `Run ${frame.runId} is not active in #${this.channel}` });
          }
          await new D1AuditLog(this.env.DB).record({
            actorId: memberId,
            action: "run.cancel",
            target: frame.runId,
            detail: { channel: this.channel, agent: run.agentId },
          });
          return this.broadcast({ type: "run.cancel", runId: frame.runId, agentId: run.agentId, by: memberId });
        }
        case "runs.reconcile": {
          if (kind !== "agent") return this.send(ws, { type: "error", error: "Only agents reconcile runs" });
          const { runs, approvalIds } = await this.serial(() =>
            new D1RunLog(this.env.DB).reconcile(this.channel, memberId, frame.keep, systemClock.now()),
          );
          for (const run of runs) {
            this.runStatus.delete(`${memberId}:${run.id}`);
            this.broadcast({ type: "run.updated", run });
          }
          const approvals = new D1ApprovalLog(this.env.DB);
          for (const id of approvalIds) {
            const approval = await approvals.get(id);
            if (approval) this.broadcast({ type: "approval.updated", approval });
          }
          return;
        }
        case "approval.request": {
          if (kind !== "agent") return this.send(ws, { type: "error", error: "Only agents request approvals" });
          const approval = await this.serial(() =>
            new D1ApprovalLog(this.env.DB).request(this.channel, memberId, frame.approval, systemClock.now()),
          );
          if (typeof approval === "string") return this.send(ws, { type: "error", error: approval });
          return this.broadcast({ type: "approval.updated", approval });
        }
        case "approval.decide": {
          if (kind !== "human") return this.send(ws, { type: "error", error: "Only humans decide approvals" });
          const approval = await this.serial(() =>
            new D1ApprovalLog(this.env.DB).decide(
              this.channel,
              memberId,
              frame.id,
              frame.allow,
              frame.message ?? null,
              systemClock.now(),
            ),
          );
          if (!approval) {
            return this.send(ws, { type: "error", error: `Approval ${frame.id} is already decided or not found` });
          }
          return this.broadcast({ type: "approval.updated", approval });
        }
        case "approval.expire": {
          if (kind !== "agent") return this.send(ws, { type: "error", error: "Only agents withdraw approvals" });
          const approval = await this.serial(() =>
            new D1ApprovalLog(this.env.DB).expire(this.channel, memberId, frame.id, systemClock.now()),
          );
          if (approval) this.broadcast({ type: "approval.updated", approval });
          return;
        }
        case "react":
          await this.react({ seq: frame.seq, memberId, emoji: frame.emoji, on: frame.on });
          return;
        case "typing": {
          const typing: ServerFrame = { type: "typing", memberId, handle, threadRootSeq: frame.threadRootSeq };
          for (const other of this.ctx.getWebSockets()) {
            if ((other.deserializeAttachment() as SocketAttachment).memberId !== memberId) this.send(other, typing);
          }
          return;
        }
        case "context":
          return this.send(ws, await this.context(frame.threadRootSeq));
        case "hello":
          return this.send(ws, {
            type: "hello",
            instance: this.instance,
            startedAt: this.startedAt,
            connections: this.ctx.getWebSockets().length,
          });
      }
    } catch (err) {
      this.send(ws, { type: "error", error: err instanceof Error ? err.message : String(err) });
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
    this.broadcastPresence(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.broadcastPresence(ws);
  }

  /** Sends the de-duplicated list of connected members, leaving out a socket that is going away. */
  private broadcastPresence(leaving?: WebSocket): void {
    const members = new Map<string, PresenceMember>();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === leaving) continue;
      const { memberId, handle } = ws.deserializeAttachment() as SocketAttachment;
      members.set(memberId, { id: memberId, handle });
    }
    const frame: ServerFrame = { type: "presence", members: [...members.values()] };
    for (const ws of this.ctx.getWebSockets()) if (ws !== leaving) this.send(ws, frame);
  }

  private async runChannel(runId: string): Promise<string | null> {
    const row = await this.env.DB.prepare("SELECT channel FROM runs WHERE id = ?")
      .bind(runId)
      .first<{ channel: string }>();
    return row?.channel ?? null;
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writes.then(work);
    this.writes = next.catch(() => {});
    return next;
  }

  private broadcast(frame: ServerFrame): void {
    for (const ws of this.ctx.getWebSockets()) this.send(ws, frame);
  }

  private send(ws: WebSocket, frame: ServerFrame): void {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      // Socket is closing; the client resumes from its last seq.
    }
  }
}
