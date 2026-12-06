import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backoffDelay, ChannelConnection, type SocketLike } from "../src/ChannelConnection.ts";

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: string[] = [];
  closed: { code?: number; reason?: string } | null = null;
  #listeners = new Map<string, ((e: any) => void)[]>();
  readonly url: string;
  readonly headers: Record<string, string>;
  constructor(url: string, headers: Record<string, string>) {
    this.url = url;
    this.headers = headers;
  }
  addEventListener(type: string, fn: (e: any) => void) {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), fn]);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
  }
  fire(type: string, event: unknown = {}) {
    if (type === "open") this.readyState = 1;
    for (const fn of this.#listeners.get(type) ?? []) fn(event);
  }
  frame(data: unknown) {
    this.fire("message", { data: JSON.stringify(data) });
  }
}

const msg = (seq: number) => ({ channel: "dev", seq, authorId: "m", body: "x", mentions: [], createdAt: "" });

describe("backoffDelay", () => {
  it("doubles from 500 ms and caps at 30 s", () => {
    const mid = () => 0.5; // no jitter
    expect([0, 1, 2, 3].map((a) => backoffDelay(a, mid))).toEqual([500, 1000, 2000, 4000]);
    expect(backoffDelay(20, mid)).toBe(30_000);
  });

  it("jitters by ±25%", () => {
    expect(backoffDelay(0, () => 0)).toBe(375);
    expect(backoffDelay(0, () => 1)).toBe(625);
  });
});

describe("ChannelConnection", () => {
  let sockets: FakeSocket[];
  const make = () =>
    new ChannelConnection({
      channel: "dev",
      token: "slick_t",
      baseUrl: "wss://example.test",
      keepAliveMs: 0,
      random: () => 0.5,
      socketFactory: (url, headers) => {
        const s = new FakeSocket(url, headers);
        sockets.push(s);
        return s;
      },
    });

  beforeEach(() => {
    sockets = [];
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("connects to the channel URL with the bearer token", () => {
    make().connect();
    expect(sockets[0]!.url).toBe("wss://example.test/ws/channels/dev");
    expect(sockets[0]!.headers).toEqual({ Authorization: "Bearer slick_t" });
  });

  it("can connect to another socket path (the launcher's, APP-65)", () => {
    new ChannelConnection({
      channel: "launcher",
      path: "/ws/launcher",
      token: "slick_t",
      baseUrl: "wss://example.test",
      keepAliveMs: 0,
      socketFactory: (url, headers) => {
        const s = new FakeSocket(url, headers);
        sockets.push(s);
        return s;
      },
    }).connect();
    expect(sockets[0]!.url).toBe("wss://example.test/ws/launcher");
  });

  it("takes lastSeq from the first ready and tracks new messages", () => {
    const c = make().connect();
    sockets[0]!.frame({
      type: "ready",
      channel: "dev",
      member: { id: "m", handle: "claude" },
      lastSeq: 4,
      instance: "i",
    });
    expect(c.lastSeq).toBe(4);
    expect(c.member).toEqual({ id: "m", handle: "claude" });
    sockets[0]!.frame({ type: "message.created", message: msg(5) });
    expect(c.lastSeq).toBe(5);
  });

  it("reconnects with backoff and resumes from the last seq it saw", () => {
    const c = make().connect();
    sockets[0]!.frame({ type: "ready", channel: "dev", member: { id: "m", handle: "c" }, lastSeq: 2, instance: "a" });
    sockets[0]!.fire("close", { code: 1006, reason: "" });
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(2);
    expect(c.reconnects).toBe(1);

    sockets[1]!.frame({ type: "ready", channel: "dev", member: { id: "m", handle: "c" }, lastSeq: 7, instance: "b" });
    expect(sockets[1]!.sent).toEqual([JSON.stringify({ type: "resume", afterSeq: 2 })]);
    sockets[1]!.frame({ type: "backlog", messages: [msg(3), msg(7)], more: false });
    expect(c.lastSeq).toBe(7);
  });

  it("does not resume when nothing was missed", () => {
    make().connect();
    sockets[0]!.frame({ type: "ready", channel: "dev", member: { id: "m", handle: "c" }, lastSeq: 2, instance: "a" });
    sockets[0]!.fire("close", { code: 1006, reason: "" });
    vi.advanceTimersByTime(500);
    sockets[1]!.frame({ type: "ready", channel: "dev", member: { id: "m", handle: "c" }, lastSeq: 2, instance: "b" });
    expect(sockets[1]!.sent).toEqual([]);
  });

  it("does not reconnect after close()", () => {
    const c = make().connect();
    c.close();
    sockets[0]!.fire("close", { code: 1000, reason: "bye" });
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.closed).toEqual({ code: 1000, reason: "bye" });
  });

  it("next() resolves with the next frame of a type", async () => {
    const c = make().connect();
    const posted = c.next<{ seq: number }>("posted");
    sockets[0]!.frame({ type: "posted", seq: 9 });
    await expect(posted).resolves.toMatchObject({ seq: 9 });
  });

  it("sends its runner id and stops reconnecting when another runner replaces it", () => {
    const c = new ChannelConnection({
      channel: "dev",
      token: "slick_t",
      baseUrl: "wss://example.test",
      keepAliveMs: 0,
      runnerId: "runner-1",
      socketFactory: (url, headers) => {
        const s = new FakeSocket(url, headers);
        sockets.push(s);
        return s;
      },
    }).connect();
    expect(sockets[0]!.headers).toEqual({ Authorization: "Bearer slick_t", "X-Slick-Runner": "runner-1" });
    let replaced = false;
    c.addEventListener("replaced", () => {
      replaced = true;
    });
    sockets[0]!.fire("close", { code: 4009, reason: "replaced by another runner for this agent" });
    vi.advanceTimersByTime(60_000);
    expect(replaced).toBe(true);
    expect(sockets).toHaveLength(1);
  });
});
