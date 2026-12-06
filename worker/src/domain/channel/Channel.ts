import { DomainError } from "../DomainError";
import type { Message } from "../message/Message";
import type { MessageBody } from "../message/MessageBody";
import type { ChannelName } from "./ChannelName";

/**
 * Aggregate root for a channel's message log.
 * Invariant: every posted message gets the next seq (strictly increasing, no gaps).
 */
export class Channel {
  private constructor(
    readonly name: ChannelName,
    private seq: number,
  ) {}

  static open(name: ChannelName, lastSeq: number): Channel {
    if (!Number.isInteger(lastSeq) || lastSeq < 0) {
      throw new DomainError(`Invalid last seq: ${lastSeq}`);
    }
    return new Channel(name, lastSeq);
  }

  get lastSeq(): number {
    return this.seq;
  }

  /**
   * Posts a message. With `inReplyTo`, the message joins that message's thread;
   * replying to a reply files it under the same root (threads are flat).
   */
  post(authorId: string, body: MessageBody, at: Date, inReplyTo?: Message): Message {
    if (authorId.trim() === "") throw new DomainError("Message author is required");
    if (inReplyTo && inReplyTo.channel !== this.name.value) {
      throw new DomainError("Cannot reply to a message in another channel");
    }
    this.seq += 1;
    return {
      channel: this.name.value,
      seq: this.seq,
      authorId,
      body: body.text,
      mentions: body.mentions,
      createdAt: at.toISOString(),
      threadRootSeq: inReplyTo ? (inReplyTo.threadRootSeq ?? inReplyTo.seq) : null,
      replyCount: 0,
    };
  }
}
