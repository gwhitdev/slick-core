import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { StdioMcp } from "../src/channel/StdioMcp.ts";

function setup() {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: Record<string, unknown>[] = [];
  let buf = "";
  output.on("data", (d) => {
    buf += String(d);
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      lines.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  const call = vi.fn(async (_name: string, args: Record<string, unknown>) => `got ${JSON.stringify(args)}`);
  const mcp = new StdioMcp({
    name: "slick",
    version: "1.0.0",
    instructions: "hello",
    capabilities: { experimental: { "claude/channel": {} }, tools: {} },
    tools: [{ name: "reply", description: "Reply", inputSchema: { type: "object", properties: {} } }],
    callTool: call,
    input,
    output,
  });
  const send = (m: unknown) => input.write(`${JSON.stringify(m)}\n`);
  const next = async () => {
    await vi.waitFor(() => expect(lines.length).toBeGreaterThan(0));
    return lines.shift()!;
  };
  return { mcp, send, next, call, lines };
}

describe("StdioMcp", () => {
  it("initializes with its capabilities and instructions, on a protocol version it supports", async () => {
    const { send, next } = setup();
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
    expect(await next()).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { experimental: { "claude/channel": {} }, tools: {} },
        serverInfo: { name: "slick", version: "1.0.0" },
        instructions: "hello",
      },
    });
    // A newer revision than we know falls back to the newest we do.
    send({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2099-01-01" } });
    expect(((await next()).result as { protocolVersion: string }).protocolVersion).toBe("2025-11-25");
  });

  it("lists and calls tools, answers ping, and rejects unknown methods", async () => {
    const { send, next, call } = setup();
    send({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    expect(((await next()).result as { tools: { name: string }[] }).tools.map((t) => t.name)).toEqual(["reply"]);
    send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "reply", arguments: { text: "hi" } } });
    expect(await next()).toEqual({
      jsonrpc: "2.0",
      id: 4,
      result: { content: [{ type: "text", text: 'got {"text":"hi"}' }] },
    });
    expect(call).toHaveBeenCalledWith("reply", { text: "hi" });
    send({ jsonrpc: "2.0", id: 5, method: "ping" });
    expect(await next()).toEqual({ jsonrpc: "2.0", id: 5, result: {} });
    send({ jsonrpc: "2.0", id: 6, method: "resources/list" });
    expect(((await next()).error as { code: number }).code).toBe(-32601);
  });

  it("turns tool failures into tool errors", async () => {
    const { send, next, call } = setup();
    call.mockRejectedValueOnce(new Error("not connected"));
    send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "reply", arguments: {} } });
    expect((await next()).result).toEqual({ isError: true, content: [{ type: "text", text: "not connected" }] });
  });

  it("sends notifications and passes incoming ones to handlers", async () => {
    const { mcp, send, next } = setup();
    mcp.notify("notifications/claude/channel", { content: "x", meta: { a: "1" } });
    expect(await next()).toEqual({
      jsonrpc: "2.0",
      method: "notifications/claude/channel",
      params: { content: "x", meta: { a: "1" } },
    });
    const got = vi.fn();
    mcp.onNotification("notifications/claude/channel/permission_request", got);
    send({
      jsonrpc: "2.0",
      method: "notifications/claude/channel/permission_request",
      params: { request_id: "abcde" },
    });
    await vi.waitFor(() => expect(got).toHaveBeenCalledWith({ request_id: "abcde" }));
  });

  it("ignores lines that aren't JSON", async () => {
    const { send, next } = setup();
    (send as (m: unknown) => void)("not json" as never);
    send({ jsonrpc: "2.0", id: 8, method: "ping" });
    expect(await next()).toMatchObject({ id: 8 });
  });
});
