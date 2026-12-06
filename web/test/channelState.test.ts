import type { MessageDto } from "@slick/shared";
import { describe, expect, it } from "vitest";
import {
  agentStatus,
  channelReducer,
  initialChannelState,
  lastSeqOf,
  pendingApprovals,
  threadOf,
  topLevel,
  typingIn,
} from "../src/lib/channelState.ts";

const msg = (seq: number, extra: Partial<MessageDto> = {}): MessageDto => ({
  channel: "dev",
  seq,
  authorId: "m",
  body: `m${seq}`,
  mentions: [],
  createdAt: "2026-12-04T00:00:00.000Z",
  threadRootSeq: null,
  replyCount: 0,
  ...extra,
});

describe("channelReducer", () => {
  it("remembers who I am from ready, and tracks who is typing where (APP-58)", () => {
    let s = channelReducer(initialChannelState, {
      type: "frame",
      frame: { type: "ready", channel: "dev", member: { id: "m_me", handle: "me" }, lastSeq: 0, instance: "i" },
    });
    expect(s.me).toBe("m_me");
    const typing = (memberId: string, handle: string, threadRootSeq: number | null) =>
      ({ type: "frame", frame: { type: "typing", memberId, handle, threadRootSeq } }) as const;
    s = channelReducer(s, typing("m_a", "ann", null));
    s = channelReducer(s, typing("m_b", "bob", 4));
    expect(typingIn(s, null)).toEqual(["ann"]);
    expect(typingIn(s, 4)).toEqual(["bob"]);
    // Expiry only removes the entry it was scheduled for, not a newer one.
    const at = s.typing.m_a!.at;
    s = channelReducer(s, typing("m_a", "ann", null));
    s = channelReducer(s, { type: "typing.expire", memberId: "m_a", at: at - 1 });
    expect(typingIn(s, null)).toEqual(["ann"]);
    s = channelReducer(s, { type: "typing.expire", memberId: "m_a", at: s.typing.m_a!.at });
    expect(typingIn(s, null)).toEqual([]);
    // Posting ends typing.
    s = channelReducer(s, { type: "frame", frame: { type: "message.created", message: msg(5, { authorId: "m_b" }) } });
    expect(typingIn(s, 4)).toEqual([]);
  });

  it("loads active runs on connect, keeps cost through progress frames, and stores agent config", () => {
    const run = {
      id: "r1",
      agentId: "m_a",
      status: "running" as const,
      triggerSeq: 1,
      threadRootSeq: 1,
      updatedAt: "2026-12-04T00:00:00.000Z",
      costUsd: 0.5,
    };
    let s = channelReducer(initialChannelState, { type: "frame", frame: { type: "runs", runs: [run] } });
    expect(agentStatus(Object.values(s.runs), "m_a")).toBe("running");
    s = channelReducer(s, {
      type: "frame",
      frame: { type: "run.updated", run: { ...run, costUsd: undefined, detail: "Bash" } },
    });
    expect(s.runs.r1?.detail).toBe("Bash");
    s = channelReducer(s, { type: "frame", frame: { type: "run.updated", run: { ...run, status: "succeeded" } } });
    expect(agentStatus(Object.values(s.runs), "m_a")).toBe("idle");
    s = channelReducer(s, {
      type: "frame",
      frame: { type: "agent.config", agentId: "m_a", config: { model: "opus" } },
    });
    expect(s.agentConfigs.m_a).toEqual({ model: "opus" });
  });

  it("merges REST pages and socket frames in seq order without duplicates", () => {
    let s = channelReducer(initialChannelState, { type: "loaded", messages: [msg(2), msg(3)] });
    s = channelReducer(s, { type: "frame", frame: { type: "message.created", message: msg(3) } });
    s = channelReducer(s, { type: "frame", frame: { type: "backlog", messages: [msg(1), msg(4)], more: false } });
    expect(s.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(lastSeqOf(s)).toBe(4);
  });

  it("replaces a message on message.updated", () => {
    let s = channelReducer(initialChannelState, { type: "loaded", messages: [msg(1)] });
    s = channelReducer(s, { type: "frame", frame: { type: "message.updated", message: msg(1, { replyCount: 2 }) } });
    expect(s.messages[0]!.replyCount).toBe(2);
  });

  it("tracks connection, presence, runs and errors", () => {
    let s = channelReducer(initialChannelState, {
      type: "frame",
      frame: { type: "ready", channel: "dev", member: { id: "m", handle: "me" }, lastSeq: 0, instance: "i" },
    });
    expect(s.connection).toBe("live");
    s = channelReducer(s, { type: "frame", frame: { type: "presence", members: [{ id: "m", handle: "me" }] } });
    expect(s.presence).toHaveLength(1);
    const run = {
      id: "r1",
      agentId: "a",
      status: "running" as const,
      triggerSeq: 1,
      threadRootSeq: null,
      updatedAt: "",
    };
    s = channelReducer(s, { type: "frame", frame: { type: "run.updated", run } });
    expect(s.runs.r1?.status).toBe("running");
    s = channelReducer(s, { type: "frame", frame: { type: "error", error: "nope" } });
    expect(s.error).toBe("nope");
    s = channelReducer(s, { type: "connection", connection: "offline" });
    expect(s.connection).toBe("offline");
  });

  it("splits top-level messages from threads", () => {
    const all = [msg(1), msg(2, { threadRootSeq: 1 }), msg(3), msg(4, { threadRootSeq: 1 })];
    expect(topLevel(all).map((m) => m.seq)).toEqual([1, 3]);
    expect(threadOf(all, 1).map((m) => m.seq)).toEqual([1, 2, 4]);
  });

  it("keeps approval cards from the connect list and live updates", () => {
    const a = {
      id: "a_1",
      runId: "r_1",
      agentId: "m_claude",
      channel: "dev",
      threadRootSeq: 4,
      tool: "Bash",
      summary: "Run: npm test",
      input: "{}",
      status: "pending" as const,
      requestedAt: "",
      decidedBy: null,
      decidedAt: null,
      note: null,
    };
    let s = channelReducer(initialChannelState, { type: "frame", frame: { type: "approvals", approvals: [a] } });
    expect(pendingApprovals(s).map((x) => x.id)).toEqual(["a_1"]);
    s = channelReducer(s, {
      type: "frame",
      frame: { type: "approval.updated", approval: { ...a, status: "approved" } },
    });
    expect(pendingApprovals(s)).toEqual([]);
    expect(s.approvals.a_1?.status).toBe("approved");
  });
});

describe("launchers (APP-65)", () => {
  it("keeps the latest list of launchers", () => {
    expect(initialChannelState.launchers).toBeNull();
    const launchers = [{ id: "m_l", handle: "launcher", host: "PC", agents: [{ handle: "claude", running: true }] }];
    const s = channelReducer(initialChannelState, { type: "frame", frame: { type: "launchers", launchers } });
    expect(s.launchers).toEqual(launchers);
  });
});
