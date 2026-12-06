import { describe, expect, it } from "vitest";
import { MessageBody } from "../../src/domain/message/MessageBody";

describe("MessageBody", () => {
  it("trims surrounding whitespace", () => {
    expect(MessageBody.create("  hi  ").text).toBe("hi");
  });

  it("rejects empty bodies", () => {
    expect(() => MessageBody.create("   ")).toThrow(/empty/i);
  });

  it("rejects bodies over 40,000 characters", () => {
    expect(() => MessageBody.create("a".repeat(40_001))).toThrow(/too long/i);
  });

  it("extracts unique, lowercased @mentions", () => {
    const body = MessageBody.create("@Claude please review, then @codex test. cc @claude");
    expect(body.mentions).toEqual(["claude", "codex"]);
  });

  it("ignores email addresses", () => {
    expect(MessageBody.create("mail me@example.com").mentions).toEqual([]);
  });
});
