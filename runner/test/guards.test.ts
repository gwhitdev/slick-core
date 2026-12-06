import type { ContextFrame, MessageDto } from "@slick/shared";
import { describe, expect, it } from "vitest";
import { isUsageLimit, loopGuard, RateLimiter } from "../src/guards.ts";
import type { Trigger } from "../src/RunQueue.ts";

const members = [
  { id: "m_me", handle: "gareth", kind: "human" as const },
  { id: "m_codex", handle: "codex", kind: "agent" as const },
  { id: "m_claude", handle: "claude", kind: "agent" as const },
];
const m = (seq: number, authorId: string, root = 1): MessageDto => ({
  channel: "dev",
  seq,
  authorId,
  body: `m${seq}`,
  mentions: [],
  createdAt: "",
  threadRootSeq: seq === root ? null : root,
  replyCount: 0,
});
const ctx = (thread: MessageDto[]): ContextFrame => ({
  type: "context",
  threadRootSeq: 1,
  thread,
  replyCount: thread.length - 1,
  before: [],
  members,
});
const t = (msg: MessageDto): Trigger => ({
  channel: "dev",
  seq: msg.seq,
  threadRootSeq: msg.threadRootSeq ?? msg.seq,
  authorId: msg.authorId,
  body: msg.body,
});
const policy = { maxAgentTurns: 3 };

describe("loopGuard", () => {
  it("always lets a person's request through", () => {
    const thread = [m(1, "m_codex"), m(2, "m_me")];
    expect(loopGuard(ctx(thread), [t(thread[1]!)], policy)).toEqual({ ok: true });
  });

  it("lets agents talk in a thread a person started, up to the turn budget", () => {
    const thread = [m(1, "m_me"), m(2, "m_claude"), m(3, "m_codex"), m(4, "m_claude")];
    expect(loopGuard(ctx(thread), [t(thread[3]!)], policy)).toEqual({ ok: true });
    const longer = [...thread, m(5, "m_codex")];
    const verdict = loopGuard(ctx(longer), [t(longer[4]!)], policy);
    expect(verdict).toMatchObject({ ok: false, reason: expect.stringMatching(/4 agent turns/) });
  });

  it("resets the budget when a person replies", () => {
    const thread = [m(1, "m_me"), m(2, "m_claude"), m(3, "m_codex"), m(4, "m_claude"), m(5, "m_me"), m(6, "m_codex")];
    expect(loopGuard(ctx(thread), [t(thread[5]!)], policy)).toEqual({ ok: true });
  });

  it("blocks agent-to-agent requests in threads an agent started", () => {
    const thread = [m(1, "m_codex"), m(2, "m_codex")];
    expect(loopGuard(ctx(thread), [t(thread[1]!)], policy)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/person started/),
    });
  });

  it("treats unknown authors and missing context as agents", () => {
    const thread = [m(1, "m_me"), m(2, "m_ghost")];
    expect(loopGuard(ctx(thread), [t(thread[1]!)], policy)).toEqual({ ok: true });
    expect(loopGuard(null, [t(m(2, "m_codex"))], policy)).toMatchObject({ ok: false });
    expect(loopGuard(null, [t(m(2, "m_me"))], policy)).toMatchObject({ ok: false });
    expect(loopGuard(null, [t(m(2, "m_me"))], policy, new Map([["m_me", "human"]]))).toEqual({ ok: true });
  });
});

describe("RateLimiter", () => {
  it("allows a number of runs per window", () => {
    let now = 0;
    const r = new RateLimiter(2, 1000, () => now);
    expect(r.take()).toBe(true);
    expect(r.take()).toBe(true);
    expect(r.take()).toBe(false);
    now = 1001;
    expect(r.take()).toBe(true);
  });
});

describe("isUsageLimit", () => {
  it("spots provider usage and rate limits", () => {
    expect(isUsageLimit("Claude AI usage limit reached|1735000000")).toBe(true);
    expect(isUsageLimit("API Error: 429 rate_limit_error")).toBe(true);
    expect(isUsageLimit("overloaded_error")).toBe(true);
    expect(isUsageLimit("error_max_turns after 6 turns")).toBe(false);
  });
});
