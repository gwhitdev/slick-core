import { DomainError } from "../DomainError";

const PICTOGRAPH = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Value object: one emoji, as used for a reaction (skin tones, flags and ZWJ sequences included). */
export class ReactionEmoji {
  static readonly MAX_CHARS = 32;

  private constructor(readonly value: string) {}

  static create(raw: string): ReactionEmoji {
    const value = raw.trim();
    if (
      !value ||
      value.length > ReactionEmoji.MAX_CHARS ||
      !PICTOGRAPH.test(value) ||
      /[\p{L}\p{N}\s<>]/u.test(value)
    ) {
      throw new DomainError("A reaction must be an emoji");
    }
    if ([...graphemes.segment(value)].length !== 1) throw new DomainError("A reaction must be one emoji");
    return new ReactionEmoji(value);
  }
}
