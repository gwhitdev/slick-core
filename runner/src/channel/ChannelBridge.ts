// Bridges Slick channels into a running Claude Code session as a Claude Code channel
// (APP-57). People @mention the bridge's agent in Slick; the message arrives in the
// session as a <channel> event; Claude answers with the `reply` tool. Tool approvals
// the session would ask for in its terminal are relayed to the thread too, and a
// person's "yes abcde" / "no abcde" there answers them.
import type { ClientFrame, MemberInfo, MessageDto } from "@slick/shared";

/** The part of ChannelConnection the bridge uses. */
export interface BridgeConnection extends EventTarget {
  readonly channel: string;
  member: { id: string; handle: string } | null;
  send(frame: ClientFrame | string): void;
  next<T = unknown>(type: string, timeoutMs?: number): Promise<T>;
}

/** The part of StdioMcp the bridge uses. */
export interface BridgeMcp {
  notify(method: string, params: Record<string, unknown>): void;
  onNotification(method: string, handler: (params: Record<string, unknown>) => void): void;
}

export interface ChannelBridgeOptions {
  connections: BridgeConnection[];
  mcp: BridgeMcp;
  /** The workspace's members, to tell people from agents and name authors. */
  members: () => Promise<MemberInfo[]>;
  /** Handles allowed to reach the session. Default: every person (never agents). */
  allow?: string[];
  log?: (line: string) => void;
}

export const CHANNEL_EVENT = "notifications/claude/channel";
export const PERMISSION_REQUEST = "notifications/claude/channel/permission_request";
export const PERMISSION_VERDICT = "notifications/claude/channel/permission";
/** Claude Code's request ids are five letters a–z without l. */
export const VERDICT = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i;

const MAX_FOLLOWED = 500;
const MAX_PREVIEW = 600;

export interface ReplyArgs {
  channel: string;
  thread_root_seq: number;
  text: string;
}

export class ChannelBridge {
  readonly #opts: ChannelBridgeOptions;
  readonly #connections = new Map<string, BridgeConnection>();
  /** `channel#root` threads the session is part of. */
  readonly #followed = new Set<string>();
  /** Approvals waiting for a person, by request id. */
  readonly #pending = new Map<string, { channel: string; threadRootSeq: number }>();
  #latest: { channel: string; threadRootSeq: number } | null = null;
  #members = new Map<string, MemberInfo>();
  /** Messages are handled one at a time, in arrival order, so a mention is followed before its replies. */
  #queue: Promise<void> = Promise.resolve();

  constructor(opts: ChannelBridgeOptions) {
    this.#opts = opts;
    for (const c of opts.connections) this.#connections.set(c.channel, c);
  }

  start(): void {
    for (const conn of this.#connections.values()) {
      conn.addEventListener("message.created", (e) => {
        this.#enqueue(conn, (e as CustomEvent<{ message: MessageDto }>).detail.message);
      });
      conn.addEventListener("backlog", (e) => {
        for (const m of (e as CustomEvent<{ messages: MessageDto[] }>).detail.messages) this.#enqueue(conn, m);
      });
    }
    this.#opts.mcp.onNotification(PERMISSION_REQUEST, (p) => this.#onPermissionRequest(p));
  }

  /** The `reply` tool: posts into a channel's thread as the bridge's agent. */
  async reply({ channel, thread_root_seq, text }: ReplyArgs): Promise<string> {
    const conn = this.#connections.get(channel);
    if (!conn)
      throw new Error(
        `#${channel} is not connected; the bridge watches ${[...this.#connections.keys()].map((c) => `#${c}`).join(", ")}`,
      );
    if (!text.trim()) throw new Error("The reply is empty");
    const threadRootSeq = Number(thread_root_seq);
    if (!Number.isInteger(threadRootSeq) || threadRootSeq < 1) throw new Error("thread_root_seq must be a message seq");
    const posted = await this.#post(conn, text, threadRootSeq);
    this.#follow(channel, threadRootSeq);
    this.#latest = { channel, threadRootSeq };
    return `Posted to #${channel} (seq ${posted})`;
  }

  async #post(conn: BridgeConnection, body: string, threadRootSeq: number): Promise<number> {
    const posted = conn.next<{ seq: number }>("posted", 20_000);
    const failed = conn.next<{ error: string }>("error", 20_000).then((e) => {
      throw new Error(e.error);
    });
    failed.catch(() => {});
    conn.send({ type: "post", body, threadRootSeq });
    const { seq } = await Promise.race([posted, failed]);
    return seq;
  }

  async #member(id: string): Promise<MemberInfo | undefined> {
    if (!this.#members.has(id)) this.#members = new Map((await this.#opts.members()).map((m) => [m.id, m]));
    return this.#members.get(id);
  }

  #enqueue(conn: BridgeConnection, m: MessageDto): void {
    this.#queue = this.#queue
      .then(() => this.#onMessage(conn, m))
      .catch((err) => this.#opts.log?.(`[bridge] ${err instanceof Error ? err.message : err}`));
  }

  async #onMessage(conn: BridgeConnection, m: MessageDto): Promise<void> {
    const self = conn.member;
    if (!self || m.authorId === self.id) return;
    const root = m.threadRootSeq ?? m.seq;
    const key = `${conn.channel}#${root}`;
    const mentioned = m.mentions.includes(self.handle);
    if (!mentioned && !this.#followed.has(key)) return;

    const author = await this.#member(m.authorId);
    if (author?.kind !== "human") return;
    if (this.#opts.allow && !this.#opts.allow.includes(author.handle)) {
      this.#opts.log?.(`[bridge] ignoring @${author.handle} (not on --allow)`);
      return;
    }

    const verdict = VERDICT.exec(m.body);
    if (verdict) {
      const id = verdict[2]!.toLowerCase();
      if (this.#pending.delete(id)) {
        const behavior = verdict[1]!.toLowerCase().startsWith("y") ? "allow" : "deny";
        this.#opts.mcp.notify(PERMISSION_VERDICT, { request_id: id, behavior });
        this.#opts.log?.(`[bridge] @${author.handle} answered ${id}: ${behavior}`);
        return;
      }
    }
    this.#follow(conn.channel, root);
    this.#latest = { channel: conn.channel, threadRootSeq: root };
    this.#opts.mcp.notify(CHANNEL_EVENT, {
      content: m.body,
      meta: { channel: conn.channel, seq: String(m.seq), thread_root_seq: String(root), author: author.handle },
    });
  }

  #follow(channel: string, root: number): void {
    const key = `${channel}#${root}`;
    this.#followed.delete(key);
    this.#followed.add(key);
    if (this.#followed.size > MAX_FOLLOWED) this.#followed.delete(this.#followed.values().next().value!);
  }

  #onPermissionRequest(p: Record<string, unknown>): void {
    const id = String(p.request_id ?? "").toLowerCase();
    const where = this.#latest;
    if (!/^[a-km-z]{5}$/.test(id) || !where) return;
    const conn = this.#connections.get(where.channel);
    if (!conn) return;
    this.#pending.set(id, where);
    const preview = String(p.input_preview ?? "").slice(0, MAX_PREVIEW);
    const body = [
      `🔐 The session wants to use **${String(p.tool_name ?? "a tool")}**: ${String(p.description ?? "")}`,
      "```",
      preview,
      "```",
      `Reply \`yes ${id}\` to allow or \`no ${id}\` to deny (or answer in the terminal).`,
    ].join("\n");
    this.#post(conn, body, where.threadRootSeq).catch((err) =>
      this.#opts.log?.(`[bridge] couldn't post the approval: ${err instanceof Error ? err.message : err}`),
    );
  }
}
