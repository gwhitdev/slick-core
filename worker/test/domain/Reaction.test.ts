import { describe, expect, it } from "vitest";
import { ReactionEmoji } from "../../src/domain/message/ReactionEmoji";

describe("ReactionEmoji", () => {
  it("accepts single emoji, including skin tones, flags and joined sequences", () => {
    for (const e of ["👍", "❤️", "👍🏽", "🇬🇧", "👩‍💻", "✅", "🎉"]) expect(ReactionEmoji.create(e).value).toBe(e);
  });

  it("trims whitespace", () => {
    expect(ReactionEmoji.create(" 🚀 ").value).toBe("🚀");
  });

  it("rejects text, empty values, several emoji and anything long", () => {
    for (const e of ["", "ok", ":+1:", "👍 nice", "<b>", "1", "#"]) {
      expect(() => ReactionEmoji.create(e), e).toThrow(/emoji/i);
    }
    expect(() => ReactionEmoji.create("👍👍")).toThrow(/one emoji/i);
  });
});
