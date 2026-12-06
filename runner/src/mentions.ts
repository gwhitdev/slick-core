import type { MessageDto } from "@slick/shared";
import type { Trigger } from "./RunQueue.ts";

/**
 * A message the agent should act on, or null. For now: any message that
 * @mentions the agent and isn't its own. Loop guards come in APP-52.
 * Replies go in the message's thread (a top-level mention starts one).
 */
export function triggerFor(message: MessageDto, self: { id: string; handle: string }): Trigger | null {
  if (message.authorId === self.id) return null;
  if (!message.mentions.includes(self.handle)) return null;
  return {
    channel: message.channel,
    seq: message.seq,
    threadRootSeq: message.threadRootSeq ?? message.seq,
    authorId: message.authorId,
    body: message.body,
  };
}
