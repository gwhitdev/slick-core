/** A channel message as it crosses the wire (REST, WebSocket, MCP). */
export interface MessageDto {
  readonly channel: string;
  readonly seq: number;
  readonly authorId: string;
  readonly body: string;
  readonly mentions: readonly string[];
  readonly createdAt: string;
  /** Seq of the thread's root message, or null for a top-level message. */
  readonly threadRootSeq: number | null;
  /** Replies in this message's thread (always 0 for replies). */
  readonly replyCount: number;
  /** Emoji reactions, oldest first; left out when there are none (APP-58). */
  readonly reactions?: readonly ReactionDto[];
}

/** Everyone who reacted to a message with one emoji, in the order they reacted. */
export interface ReactionDto {
  readonly emoji: string;
  readonly memberIds: readonly string[];
}

/** Marks where a search match starts and ends inside `SearchHitDto.snippet`. */
export const HIGHLIGHT_START = "";
export const HIGHLIGHT_END = "";

/** A message found by search, with the matching part of its body. */
export interface SearchHitDto extends MessageDto {
  /** A short excerpt with each match between HIGHLIGHT_START and HIGHLIGHT_END. */
  readonly snippet: string;
}
