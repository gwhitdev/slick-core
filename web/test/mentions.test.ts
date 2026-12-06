import { describe, expect, it } from "vitest";
import { insertMention, matchHandles, mentionQuery } from "../src/lib/mentions.ts";

describe("mentions", () => {
  it("finds the partial @handle before the caret", () => {
    expect(mentionQuery("hi @cl", 6)).toEqual({ query: "cl", start: 3 });
    expect(mentionQuery("@", 1)).toEqual({ query: "", start: 0 });
    expect(mentionQuery("mail me@example", 15)).toBeNull();
    expect(mentionQuery("hi @claude done", 15)).toBeNull();
  });

  it("ranks prefix matches before substring matches", () => {
    expect(matchHandles(["codex", "claude", "declan"], "cl")).toEqual(["claude", "declan"]);
    expect(matchHandles(["b", "a"], "")).toEqual(["a", "b"]);
  });

  it("inserts the handle with a trailing space", () => {
    expect(insertMention("hi @cl there", 3, 6, "claude")).toEqual({ text: "hi @claude  there", caret: 11 });
  });
});
