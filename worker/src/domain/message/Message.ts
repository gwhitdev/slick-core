/** A message as posted to a channel. Immutable once created, except its reply count. */
export interface Message {
  readonly channel: string;
  readonly seq: number;
  readonly authorId: string;
  readonly body: string;
  readonly mentions: readonly string[];
  readonly createdAt: string;
  /** Seq of the thread's root message, or null for a top-level message. Threads are flat. */
  readonly threadRootSeq: number | null;
  /** Replies in this message's thread (always 0 for replies). */
  readonly replyCount: number;
  /** Emoji reactions, oldest first; absent when there are none. */
  readonly reactions?: readonly Reaction[];
}

export interface Reaction {
  readonly emoji: string;
  readonly memberIds: readonly string[];
}

/** Most different emoji one message can carry. */
export const MAX_REACTION_EMOJI = 20;

/** A message found by search, with an excerpt around the matches. */
export interface SearchHit extends Message {
  /** Matches are wrapped in U+E000 … U+E001 (HIGHLIGHT_START / HIGHLIGHT_END in @slick/shared). */
  readonly snippet: string;
}
