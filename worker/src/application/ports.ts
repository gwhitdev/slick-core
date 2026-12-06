import type { Message, SearchHit } from "../domain/message/Message";

/** Port: persistence for a single channel's message log. */
export interface ChannelMessageRepository {
  lastSeq(): number;
  get(seq: number): Message | null;
  append(message: Message): void;
  listAfter(afterSeq: number, limit: number): Message[];
  /** The newest messages with seq < beforeSeq, in seq order. */
  listBefore(beforeSeq: number, limit: number): Message[];
  /** The root (if after afterSeq) and its replies, in seq order. */
  listThread(rootSeq: number, afterSeq: number, limit: number): Message[];
  listMentions(handle: string, afterSeq: number, limit: number): Message[];
  /** Newest first; `fts` is a SearchQuery's FTS5 query. */
  search(fts: string, limit: number): SearchHit[];
  react(seq: number, emoji: string, memberId: string, on: boolean, at: Date): void;
  /** The different emoji on a message. */
  reactionEmoji(seq: number): string[];
  readCursor(memberId: string): number;
  markRead(memberId: string, seq: number, at: Date): number;
}

export interface Clock {
  now(): Date;
}

import type { Member } from "../domain/member/Member";

/** Port: members (people and agents) and their tokens. */
export interface MemberRepository {
  findByTokenHash(tokenHash: string): Promise<Member | null>;
  findByEmail(email: string): Promise<Member | null>;
  /** Handles beginning with prefix, to pick a free one without a query per guess. */
  handlesStartingWith(prefix: string): Promise<Set<string>>;
  createHuman(member: { id: string; handle: string; email: string }): Promise<void>;
}

export interface AuditEntry {
  actorId: string | null;
  action: string;
  target?: string | null;
  detail?: Record<string, unknown>;
}

/** Port: append-only record of security-relevant actions. */
export interface AuditLog {
  record(entry: AuditEntry): Promise<void>;
}
