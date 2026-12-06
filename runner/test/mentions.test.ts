import type { MessageDto } from "@slick/shared";
import { describe, expect, it } from "vitest";
import { triggerFor } from "../src/mentions.ts";

const self = { id: "m_claude", handle: "claude" };
const message = (over: Partial<MessageDto> = {}): MessageDto => ({
  channel: "dev",
  seq: 7,
  authorId: "m_me",
  body: "@claude please look",
  mentions: ["claude"],
  createdAt: "2026-12-04T00:00:00Z",
  threadRootSeq: null,
  replyCount: 0,
  ...over,
});

describe("triggerFor", () => {
  it("starts a thread on a top-level mention", () => {
    expect(triggerFor(message(), self)).toEqual({
      channel: "dev",
      seq: 7,
      threadRootSeq: 7,
      authorId: "m_me",
      body: "@claude please look",
    });
  });

  it("stays in the thread for a mention inside one", () => {
    expect(triggerFor(message({ threadRootSeq: 3 }), self)?.threadRootSeq).toBe(3);
  });

  it("ignores messages without a mention, and the agent's own messages", () => {
    expect(triggerFor(message({ mentions: ["codex"] }), self)).toBeNull();
    expect(triggerFor(message({ authorId: "m_claude" }), self)).toBeNull();
  });
});
