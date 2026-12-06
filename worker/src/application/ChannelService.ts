import { Channel } from "../domain/channel/Channel";
import { ChannelName } from "../domain/channel/ChannelName";
import { DomainError } from "../domain/DomainError";
import { MAX_REACTION_EMOJI, type Message, type SearchHit } from "../domain/message/Message";
import { MessageBody } from "../domain/message/MessageBody";
import { ReactionEmoji } from "../domain/message/ReactionEmoji";
import { SearchQuery } from "../domain/message/SearchQuery";
import type { ChannelMessageRepository, Clock } from "./ports";

export interface PostMessageCommand {
  authorId: string;
  body: string;
  /** Reply in the thread of this message. */
  threadRootSeq?: number | null;
}

export interface ListThreadQuery {
  rootSeq: number;
  afterSeq?: number;
  limit?: number;
}

export interface ListMentionsQuery {
  handle: string;
  afterSeq: number;
  limit: number;
}

export interface MarkReadCommand {
  memberId: string;
  seq: number;
}

export interface ListMessagesQuery {
  afterSeq: number;
  limit: number;
  /** When set, page backwards: the newest messages below this seq. */
  beforeSeq?: number;
}

export interface ReactCommand {
  seq: number;
  memberId: string;
  emoji: string;
  /** true adds the member's reaction, false removes it. */
  on: boolean;
}

export interface SearchQueryInput {
  query: string;
  limit: number;
}

export const MAX_PAGE_SIZE = 50;

/** Longest a wait_for_messages call may block. Kept under agent tool timeouts. */
export const MAX_WAIT_MS = 45_000;

export interface WaitForMessagesQuery {
  afterSeq: number;
  timeoutMs: number;
}

export interface WaitForMessagesResult {
  messages: Message[];
  /** Highest seq returned, or the caller's cursor when nothing arrived. */
  cursor: number;
  timedOut: boolean;
}

/** Application service: use cases for one channel. */
export class ChannelService {
  constructor(
    private readonly channelName: string,
    private readonly repo: ChannelMessageRepository,
    private readonly clock: Clock,
  ) {}

  postMessage(cmd: PostMessageCommand): Message {
    const channel = Channel.open(ChannelName.create(this.channelName), this.repo.lastSeq());
    const parent = cmd.threadRootSeq == null ? undefined : this.requireMessage(cmd.threadRootSeq);
    const message = channel.post(cmd.authorId, MessageBody.create(cmd.body), this.clock.now(), parent);
    this.repo.append(message);
    return message;
  }

  lastSeq(): number {
    return this.repo.lastSeq();
  }

  getMessage(seq: number): Message | null {
    return this.repo.get(seq);
  }

  listMessages(query: ListMessagesQuery): Message[] {
    if (query.beforeSeq !== undefined) return this.repo.listBefore(cursor(query.beforeSeq), pageSize(query.limit));
    return this.repo.listAfter(cursor(query.afterSeq), pageSize(query.limit));
  }

  listThread(query: ListThreadQuery): Message[] {
    const root = this.requireMessage(query.rootSeq);
    const rootSeq = root.threadRootSeq ?? root.seq;
    return this.repo.listThread(rootSeq, cursor(query.afterSeq ?? 0), pageSize(query.limit ?? MAX_PAGE_SIZE));
  }

  listMentions(query: ListMentionsQuery): Message[] {
    return this.repo.listMentions(query.handle.toLowerCase(), cursor(query.afterSeq), pageSize(query.limit));
  }

  /** Adds or removes a member's emoji reaction; returns the message as it now is. */
  react(cmd: ReactCommand): Message {
    const message = this.requireMessage(cmd.seq);
    const emoji = ReactionEmoji.create(cmd.emoji).value;
    if (cmd.on) {
      const used = this.repo.reactionEmoji(message.seq);
      if (!used.includes(emoji) && used.length >= MAX_REACTION_EMOJI) {
        throw new DomainError(`A message can have at most ${MAX_REACTION_EMOJI} different reactions`);
      }
    }
    this.repo.react(message.seq, emoji, cmd.memberId, cmd.on, this.clock.now());
    return this.requireMessage(message.seq);
  }

  search(query: SearchQueryInput): SearchHit[] {
    const q = SearchQuery.parse(query.query);
    return q.isEmpty ? [] : this.repo.search(q.fts, pageSize(query.limit));
  }

  readCursor(memberId: string): number {
    return this.repo.readCursor(memberId);
  }

  markRead(cmd: MarkReadCommand): number {
    const seq = Math.min(cursor(cmd.seq), this.repo.lastSeq());
    return this.repo.markRead(cmd.memberId, seq, this.clock.now());
  }

  private requireMessage(seq: number): Message {
    const message = Number.isInteger(seq) && seq > 0 ? this.repo.get(seq) : null;
    if (!message) throw new DomainError(`No message ${seq} in #${this.channelName}`);
    return message;
  }
}

const cursor = (n: number) => Math.max(0, Math.floor(Number.isFinite(n) ? n : 0));
const pageSize = (n: number) =>
  Math.min(Math.max(1, Math.floor(Number.isFinite(n) ? n : MAX_PAGE_SIZE)), MAX_PAGE_SIZE);
