import { DomainError } from "../DomainError";

export const MAX_BODY_LENGTH = 40_000;

// An @handle not preceded by a word character (so emails don't match).
const MENTION = /(?<![\w.])@([a-z0-9][a-z0-9_-]{0,39})/gi;

/** Value object: validated markdown message text plus the handles it mentions. */
export class MessageBody {
  private constructor(
    readonly text: string,
    readonly mentions: readonly string[],
  ) {}

  static create(raw: string): MessageBody {
    const text = raw.trim();
    if (text.length === 0) throw new DomainError("Message body is empty");
    if (text.length > MAX_BODY_LENGTH) {
      throw new DomainError(`Message body is too long (max ${MAX_BODY_LENGTH} characters)`);
    }
    const mentions = [...new Set([...text.matchAll(MENTION)].map((m) => m[1]!.toLowerCase()))];
    return new MessageBody(text, mentions);
  }
}
