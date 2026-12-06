import type { ClientFrame, MessageDto } from "@slick/shared";
import { describe, expect, it, vi } from "vitest";
import { type BridgeConnection, type BridgeMcp, ChannelBridge } from "../src/channel/ChannelBridge.ts";

const members = [
  { id: "m_me", handle: "gareth", kind: "human" as const },
  { id: "m_sam", handle: "sam", kind: "human" as const },
  { id: "m_codex", handle: "codex", kind: "agent" as const },
  { id: "m_session", handle: "session", kind: "agent" as const },
];

class FakeConn extends EventTarget implements BridgeConnection {
  sent: ClientFrame[] = [];
  member = { id: "m_session", handle: "session" };
  readonly channel: string;
  constructor(channel: string) {
    super();
    this.channel = channel;
  }
  send(frame: ClientFrame | string) {
    if (typeof frame === "string") return;
    this.sent.push(frame);
    if (frame.type === "post") queueMicrotask(() => this.emit("posted", { type: "posted", seq: 99 }));
  }
  async next<T>(type: string): Promise<T> {
    return new Promise((resolve) =>
      this.addEventListener(type, (e) => resolve((e as CustomEvent<T>).detail), { once: true }),
    );
  }
  emit(type: string, detail: unknown) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
  message(m: Partial<MessageDto> & { seq: number; authorId: string; body: string }) {
    const message: MessageDto = {
      channel: this.channel,
      mentions: [...m.body.matchAll(/@([a-z0-9_-]+)/g)].map((x) => x[1]!),
      createdAt: "",
      threadRootSeq: null,
      replyCount: 0,
      ...m,
    };
    this.emit("message.created", { type: "message.created", message });
  }
}

function setup(opts: { allow?: string[] } = {}) {
  const general = new FakeConn("general");
  const notes: { method: string; params: Record<string, unknown> }[] = [];
  const handlers = new Map<string, (p: Record<string, unknown>) => void>();
  const mcp: BridgeMcp = {
    notify: (method, params) => notes.push({ method, params }),
    onNotification: (method, fn) => handlers.set(method, fn),
  };
  const bridge = new ChannelBridge({
    connections: [general],
    mcp,
    members: async () => members,
    allow: opts.allow,
    log: () => {},
  });
  bridge.start();
  const events = () => notes.filter((n) => n.method === "notifications/claude/channel");
  const verdicts = () => notes.filter((n) => n.method === "notifications/claude/channel/permission");
  const permissionRequest = (params: Record<string, unknown>) =>
    handlers.get("notifications/claude/channel/permission_request")!(params);
  return { general, bridge, events, verdicts, permissionRequest };
}

describe("ChannelBridge", () => {
  it("pushes a person's @mention into the session with where it came from", async () => {
    const { general, events } = setup();
    general.message({ seq: 5, authorId: "m_me", body: "@session what's failing in CI?" });
    await vi.waitFor(() => expect(events()).toHaveLength(1));
    expect(events()[0]!.params).toEqual({
      content: "@session what's failing in CI?",
      meta: { channel: "general", seq: "5", thread_root_seq: "5", author: "gareth" },
    });
  });

  it("ignores its own messages, agents, unmentioned messages and people not on the allowlist", async () => {
    const { general, events } = setup({ allow: ["gareth"] });
    general.message({ seq: 1, authorId: "m_session", body: "@session talking to myself" });
    general.message({ seq: 2, authorId: "m_codex", body: "@session do this" });
    general.message({ seq: 3, authorId: "m_me", body: "no mention here" });
    general.message({ seq: 4, authorId: "m_sam", body: "@session I'm not allowed" });
    general.message({ seq: 5, authorId: "m_me", body: "@session but I am" });
    await vi.waitFor(() => expect(events()).toHaveLength(1));
    expect(events()[0]!.params.meta).toMatchObject({ seq: "5" });
  });

  it("follows a thread once it has been mentioned or has replied there", async () => {
    const { general, bridge, events } = setup();
    general.message({ seq: 5, authorId: "m_me", body: "@session look at this" });
    general.message({ seq: 6, authorId: "m_me", body: "and also this", threadRootSeq: 5 });
    general.message({ seq: 7, authorId: "m_me", body: "unrelated thread reply", threadRootSeq: 3 });
    await vi.waitFor(() => expect(events()).toHaveLength(2));
    expect(events()[1]!.params).toMatchObject({ content: "and also this", meta: { thread_root_seq: "5" } });

    expect(await bridge.reply({ channel: "general", thread_root_seq: 8, text: "started a thread" })).toMatch(/seq 99/);
    general.message({ seq: 9, authorId: "m_me", body: "thanks", threadRootSeq: 8 });
    await vi.waitFor(() => expect(events()).toHaveLength(3));
  });

  it("replies in the thread through the channel's socket", async () => {
    const { general, bridge } = setup();
    expect(await bridge.reply({ channel: "general", thread_root_seq: 5, text: "Looking now" })).toBe(
      "Posted to #general (seq 99)",
    );
    expect(general.sent).toEqual([{ type: "post", body: "Looking now", threadRootSeq: 5 }]);
    await expect(bridge.reply({ channel: "nope", thread_root_seq: 5, text: "x" })).rejects.toThrow(/not connected/);
    await expect(bridge.reply({ channel: "general", thread_root_seq: 5, text: "  " })).rejects.toThrow(/empty/);
  });

  it("relays a tool approval to the latest thread and sends back a person's verdict", async () => {
    const { general, events, verdicts, permissionRequest } = setup();
    general.message({ seq: 5, authorId: "m_me", body: "@session run the tests" });
    await vi.waitFor(() => expect(events()).toHaveLength(1));
    permissionRequest({
      request_id: "abcde",
      tool_name: "Bash",
      description: "Run the test suite",
      input_preview: '{"command": "npm test"}',
    });
    await vi.waitFor(() => expect(general.sent).toHaveLength(1));
    const prompt = general.sent[0] as { type: "post"; body: string; threadRootSeq: number };
    expect(prompt.threadRootSeq).toBe(5);
    expect(prompt.body).toContain("**Bash**");
    expect(prompt.body).toContain("Run the test suite");
    expect(prompt.body).toContain("npm test");
    expect(prompt.body).toContain("`yes abcde`");

    // An agent can't answer, nor can an unknown id; the person's answer is not forwarded as a message.
    general.message({ seq: 10, authorId: "m_codex", body: "yes abcde", threadRootSeq: 5 });
    general.message({ seq: 11, authorId: "m_me", body: "yes zzzzz", threadRootSeq: 5 });
    general.message({ seq: 12, authorId: "m_me", body: " Yes ABCDE ", threadRootSeq: 5 });
    await vi.waitFor(() => expect(verdicts()).toHaveLength(1));
    expect(verdicts()[0]!.params).toEqual({ request_id: "abcde", behavior: "allow" });
    await new Promise((r) => setTimeout(r, 10));
    expect(events().map((e) => e.params.content)).toEqual(["@session run the tests", "yes zzzzz"]);

    // Answered once only.
    general.message({ seq: 13, authorId: "m_me", body: "no abcde", threadRootSeq: 5 });
    await new Promise((r) => setTimeout(r, 10));
    expect(verdicts()).toHaveLength(1);
  });

  it("denies with no", async () => {
    const { general, events, verdicts, permissionRequest } = setup();
    general.message({ seq: 5, authorId: "m_me", body: "@session go" });
    await vi.waitFor(() => expect(events()).toHaveLength(1));
    permissionRequest({ request_id: "qwert", tool_name: "Write", description: "Write a.ts", input_preview: "{}" });
    await vi.waitFor(() => expect(general.sent).toHaveLength(1));
    general.message({ seq: 6, authorId: "m_me", body: "n qwert", threadRootSeq: 5 });
    await vi.waitFor(() => expect(verdicts()[0]?.params).toEqual({ request_id: "qwert", behavior: "deny" }));
  });

  it("leaves approvals to the terminal when nobody has asked it anything yet", async () => {
    const { general, permissionRequest } = setup();
    permissionRequest({ request_id: "abcde", tool_name: "Bash", description: "x", input_preview: "{}" });
    await new Promise((r) => setTimeout(r, 10));
    expect(general.sent).toEqual([]);
  });
});
