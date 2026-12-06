import { describe, expect, it } from "vitest";
import { Channel } from "../../src/domain/channel/Channel";
import { ChannelName } from "../../src/domain/channel/ChannelName";
import { MessageBody } from "../../src/domain/message/MessageBody";

const at = new Date("2026-12-04T12:00:00Z");

describe("Channel aggregate", () => {
  it("assigns monotonically increasing seq numbers starting at 1", () => {
    const channel = Channel.open(ChannelName.create("dev"), 0);
    const a = channel.post("me", MessageBody.create("one"), at);
    const b = channel.post("claude", MessageBody.create("two"), at);
    expect([a.seq, b.seq]).toEqual([1, 2]);
    expect(channel.lastSeq).toBe(2);
  });

  it("continues from the persisted last seq", () => {
    const channel = Channel.open(ChannelName.create("dev"), 41);
    expect(channel.post("me", MessageBody.create("hi"), at).seq).toBe(42);
  });

  it("carries mentions from the body onto the message", () => {
    const channel = Channel.open(ChannelName.create("dev"), 0);
    const msg = channel.post("me", MessageBody.create("@claude go"), at);
    expect(msg.mentions).toEqual(["claude"]);
  });

  it("rejects an empty author id", () => {
    const channel = Channel.open(ChannelName.create("dev"), 0);
    expect(() => channel.post("", MessageBody.create("x"), at)).toThrow(/author/i);
  });
});

describe("Channel threads", () => {
  const root = () => {
    const channel = Channel.open(ChannelName.create("dev"), 0);
    return { channel, root: channel.post("me", MessageBody.create("root"), at) };
  };

  it("posts top-level messages with no thread root", () => {
    const { root: r } = root();
    expect(r.threadRootSeq).toBeNull();
    expect(r.replyCount).toBe(0);
  });

  it("posts a reply under its thread root", () => {
    const { channel, root: r } = root();
    const reply = channel.post("claude", MessageBody.create("reply"), at, r);
    expect(reply.seq).toBe(2);
    expect(reply.threadRootSeq).toBe(1);
  });

  it("files a reply to a reply under the original root (threads are flat)", () => {
    const { channel, root: r } = root();
    const reply = channel.post("claude", MessageBody.create("reply"), at, r);
    const nested = channel.post("me", MessageBody.create("again"), at, reply);
    expect(nested.threadRootSeq).toBe(1);
  });

  it("rejects a thread root from another channel", () => {
    const { root: r } = root();
    const other = Channel.open(ChannelName.create("ops"), 0);
    expect(() => other.post("me", MessageBody.create("x"), at, r)).toThrow(/another channel/i);
  });
});
