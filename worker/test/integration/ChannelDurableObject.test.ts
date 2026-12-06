import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { SqliteChannelMessageRepository } from "../../src/infrastructure/SqliteChannelMessageRepository";

describe("ChannelDurableObject", () => {
  it("persists posted messages with sequential seq and lists them after a seq", async () => {
    const stub = env.CHANNEL.getByName("dev");
    const first = await stub.postMessage({ authorId: "me", body: "hello @claude" });
    const second = await stub.postMessage({ authorId: "claude", body: "hi!" });

    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
    expect(first.mentions).toEqual(["claude"]);

    const after1 = await stub.listMessages({ afterSeq: 1, limit: 50 });
    expect(after1.map((m) => m.body)).toEqual(["hi!"]);
  });

  it("keeps channels isolated", async () => {
    await env.CHANNEL.getByName("a").postMessage({ authorId: "me", body: "in a" });
    const inB = await env.CHANNEL.getByName("b").listMessages({ afterSeq: 0, limit: 50 });
    expect(inB).toEqual([]);
  });

  describe("waitForMessages", () => {
    it("returns at once when there are messages after the cursor", async () => {
      const stub = env.CHANNEL.getByName("wait-backlog");
      await stub.postMessage({ authorId: "me", body: "already here" });
      const started = Date.now();
      const res = await stub.waitForMessages({ afterSeq: 0, timeoutMs: 5000 });
      expect(Date.now() - started).toBeLessThan(1000);
      expect(res.messages.map((m) => m.body)).toEqual(["already here"]);
      expect(res.cursor).toBe(1);
      expect(res.timedOut).toBe(false);
    });

    it("waits for the next post and returns it", async () => {
      const stub = env.CHANNEL.getByName("wait-live");
      const waiting = stub.waitForMessages({ afterSeq: 0, timeoutMs: 5000 });
      await new Promise((r) => setTimeout(r, 50));
      await stub.postMessage({ authorId: "me", body: "arrived" });
      const res = await waiting;
      expect(res.messages.map((m) => m.body)).toEqual(["arrived"]);
      expect(res.timedOut).toBe(false);
    });

    it("times out with no messages and keeps the cursor", async () => {
      const stub = env.CHANNEL.getByName("wait-quiet");
      const res = await stub.waitForMessages({ afterSeq: 7, timeoutMs: 100 });
      expect(res).toEqual({ messages: [], cursor: 7, timedOut: true });
    });

    it("caps the wait at 45 seconds", async () => {
      const { MAX_WAIT_MS } = await import("../../src/application/ChannelService");
      expect(MAX_WAIT_MS).toBe(45_000);
    });
  });

  describe("threads", () => {
    it("stores replies under their root and counts them", async () => {
      const stub = env.CHANNEL.getByName("threads");
      const root = await stub.postMessage({ authorId: "me", body: "root" });
      await stub.postMessage({ authorId: "me", body: "unrelated" });
      const reply = await stub.postMessage({ authorId: "claude", body: "reply", threadRootSeq: root.seq });
      await stub.postMessage({ authorId: "me", body: "reply to reply", threadRootSeq: reply.seq });

      expect(reply.threadRootSeq).toBe(root.seq);
      const thread = (await stub.listThread({ rootSeq: root.seq }))!;
      expect(thread.map((m) => m.body)).toEqual(["root", "reply", "reply to reply"]);
      expect(thread[0]!.replyCount).toBe(2);
      expect(thread.slice(1).every((m) => m.threadRootSeq === root.seq)).toBe(true);
    });

    it("pages a thread after a seq", async () => {
      const stub = env.CHANNEL.getByName("threads-page");
      const root = await stub.postMessage({ authorId: "me", body: "root" });
      const r1 = await stub.postMessage({ authorId: "me", body: "r1", threadRootSeq: root.seq });
      await stub.postMessage({ authorId: "me", body: "r2", threadRootSeq: root.seq });
      const page = (await stub.listThread({ rootSeq: root.seq, afterSeq: r1.seq }))!;
      expect(page.map((m) => m.body)).toEqual(["r2"]);
    });

    it("rejects a reply to a message that does not exist", async () => {
      const post = async () =>
        env.CHANNEL.getByName("threads-missing").postMessage({ authorId: "me", body: "x", threadRootSeq: 99 });
      await expect(post()).rejects.toThrow(/no message 99/i);
    });
  });

  describe("mentions", () => {
    it("lists messages that mention a handle, after a seq", async () => {
      const stub = env.CHANNEL.getByName("mentions");
      await stub.postMessage({ authorId: "me", body: "hi @claude" });
      await stub.postMessage({ authorId: "me", body: "hi @codex" });
      const second = await stub.postMessage({ authorId: "me", body: "again @Claude and @codex" });
      const all = await stub.listMentions({ handle: "claude", afterSeq: 0, limit: 10 });
      expect(all.map((m) => m.seq)).toEqual([1, second.seq]);
      const later = await stub.listMentions({ handle: "claude", afterSeq: 1, limit: 10 });
      expect(later.map((m) => m.seq)).toEqual([second.seq]);
    });
  });

  describe("read cursors", () => {
    it("starts at 0 and only moves forward", async () => {
      const stub = env.CHANNEL.getByName("cursors");
      for (let i = 0; i < 6; i++) await stub.postMessage({ authorId: "me", body: `m${i}` });
      expect(await stub.readCursor("m_me")).toBe(0);
      expect(await stub.markRead({ memberId: "m_me", seq: 5 })).toBe(5);
      expect(await stub.markRead({ memberId: "m_me", seq: 3 })).toBe(5);
      expect(await stub.readCursor("m_me")).toBe(5);
      expect(await stub.readCursor("m_other")).toBe(0);
    });

    it("never points past the last message", async () => {
      const stub = env.CHANNEL.getByName("cursors-cap");
      await stub.postMessage({ authorId: "me", body: "only" });
      expect(await stub.markRead({ memberId: "m_me", seq: 99 })).toBe(1);
    });
  });

  it("upgrades a channel stored with the original schema", async () => {
    const stub = env.CHANNEL.getByName("legacy");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      // Rebuild the APP-35 layout: messages only, mentions as JSON, no schema version.
      for (const t of ["messages_fts", "reactions", "messages", "message_mentions", "read_cursors", "_schema"])
        sql.exec(`DROP TABLE IF EXISTS ${t}`);
      sql.exec(
        "CREATE TABLE messages (seq INTEGER PRIMARY KEY, author_id TEXT NOT NULL, body TEXT NOT NULL, mentions TEXT NOT NULL, created_at TEXT NOT NULL)",
      );
      sql.exec("INSERT INTO messages VALUES (1, 'me', 'old @claude', '[\"claude\"]', '2026-12-01T00:00:00.000Z')");

      const repo = new SqliteChannelMessageRepository(sql, "legacy");
      expect(repo.listAfter(0, 10)).toEqual([
        {
          channel: "legacy",
          seq: 1,
          authorId: "me",
          body: "old @claude",
          mentions: ["claude"],
          createdAt: "2026-12-01T00:00:00.000Z",
          threadRootSeq: null,
          replyCount: 0,
        },
      ]);
      expect(repo.listMentions("claude", 0, 10).map((m) => m.seq)).toEqual([1]);
      // Search covers messages stored before it existed, and new ones (APP-58).
      expect(repo.search('"old"*', 10).map((m) => m.seq)).toEqual([1]);
      repo.append({ ...repo.get(1)!, seq: 2, body: "newer and older", mentions: [] });
      expect(repo.search('"old"*', 10).map((m) => m.seq)).toEqual([2, 1]);
      // Running the migrations again is a no-op.
      new SqliteChannelMessageRepository(sql, "legacy");
      expect(repo.lastSeq()).toBe(2);
    });
  });

  it("surfaces domain validation errors", async () => {
    // Wrap in an async fn so Vitest inspects a native Promise, not a pipelined RpcPromise.
    const post = async () => env.CHANNEL.getByName("dev").postMessage({ authorId: "me", body: "   " });
    await expect(post()).rejects.toThrow(/empty/i);
  });
});

describe("reactions (APP-58)", () => {
  it("toggles a member's reaction and returns the updated message", async () => {
    const stub = env.CHANNEL.getByName("reactions-basic");
    await stub.postMessage({ authorId: "m_me", body: "ship it?" });
    expect((await stub.react({ seq: 1, memberId: "m_me", emoji: "👍", on: true })).reactions).toEqual([
      { emoji: "👍", memberIds: ["m_me"] },
    ]);
    await stub.react({ seq: 1, memberId: "m_claude", emoji: "👍", on: true });
    await stub.react({ seq: 1, memberId: "m_claude", emoji: "🎉", on: true });
    // Reacting twice is a no-op.
    await stub.react({ seq: 1, memberId: "m_claude", emoji: "🎉", on: true });
    const [listed] = await stub.listMessages({ afterSeq: 0, limit: 10 });
    expect(listed!.reactions).toEqual([
      { emoji: "👍", memberIds: ["m_me", "m_claude"] },
      { emoji: "🎉", memberIds: ["m_claude"] },
    ]);
    const off = await stub.react({ seq: 1, memberId: "m_me", emoji: "👍", on: false });
    expect(off.reactions).toEqual([
      { emoji: "👍", memberIds: ["m_claude"] },
      { emoji: "🎉", memberIds: ["m_claude"] },
    ]);
    await stub.react({ seq: 1, memberId: "m_claude", emoji: "👍", on: false });
    await stub.react({ seq: 1, memberId: "m_claude", emoji: "🎉", on: false });
    expect((await stub.listMessages({ afterSeq: 0, limit: 10 }))[0]).not.toHaveProperty("reactions");
  });

  it("rejects unknown messages, non-emoji and too many different emoji", async () => {
    const stub = env.CHANNEL.getByName("reactions-limits");
    await stub.postMessage({ authorId: "m_me", body: "x" });
    const react = async (seq: number, emoji: string) => stub.react({ seq, memberId: "m_me", emoji, on: true });
    await expect(react(9, "👍")).rejects.toThrow(/No message 9/);
    await expect(react(1, "lol")).rejects.toThrow(/emoji/i);
    const many = [
      "😀",
      "😁",
      "😂",
      "🤣",
      "😃",
      "😄",
      "😅",
      "😆",
      "😉",
      "😊",
      "😋",
      "😎",
      "😍",
      "😘",
      "🥰",
      "😗",
      "😙",
      "🥲",
      "😚",
      "🙂",
    ];
    for (const e of many) await react(1, e);
    await expect(react(1, "🤗")).rejects.toThrow(/20 different/);
    // An existing emoji can still be added to.
    await expect(stub.react({ seq: 1, memberId: "m_other", emoji: "😀", on: true })).resolves.toBeTruthy();
  });
});
