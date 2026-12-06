// Stateless MCP over Streamable HTTP, by hand (APP-64). The MCP SDK, the agents
// handler and zod made the Worker bundle ~1.3 MB, and /mcp CPU spiked past the free
// plan's 10 ms on cold isolates. Slick only serves tools, answers every POST with
// plain JSON, keeps no sessions and opens no server-to-client stream.
import type { ObjectSchema } from "./schema";

/** Revisions we speak, oldest first; anything else gets the newest. */
export const PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"] as const;

export type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

export interface Tool {
  name: string;
  description: string;
  input: ObjectSchema<unknown>;
  call(args: unknown): Promise<ToolResult>;
}

export interface McpServerInfo {
  name: string;
  version: string;
}

type Id = string | number | null;
type RpcMessage = { jsonrpc: "2.0"; id?: Id; method?: unknown; params?: Record<string, unknown> };
type RpcReply = { jsonrpc: "2.0"; id: Id } & ({ result: unknown } | { error: { code: number; message: string } });

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

const failure = (id: Id, code: number, message: string): RpcReply => ({ jsonrpc: "2.0", id, error: { code, message } });
const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Handles one HTTP request to /mcp. Tools are built per request (they close over the caller). */
export async function handleMcp(req: Request, server: McpServerInfo, tools: () => Tool[]): Promise<Response> {
  if (req.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(failure(null, PARSE_ERROR, "Parse error"), 400);
  }

  let toolList: Tool[] | null = null;
  const lazyTools = () => {
    toolList ??= tools();
    return toolList;
  };
  const one = (msg: unknown) => handleMessage(msg, server, lazyTools);

  if (Array.isArray(body)) {
    const replies = (await Promise.all(body.map(one))).filter((r): r is RpcReply => r !== null);
    return replies.length ? jsonResponse(replies) : new Response(null, { status: 202 });
  }
  const reply = await one(body);
  return reply ? jsonResponse(reply) : new Response(null, { status: 202 });
}

async function handleMessage(msg: unknown, server: McpServerInfo, tools: () => Tool[]): Promise<RpcReply | null> {
  if (typeof msg !== "object" || msg === null) return failure(null, INVALID_REQUEST, "Invalid request");
  const { id, method, params = {} } = msg as RpcMessage;
  // Notifications and responses (to requests we never send) need no answer.
  if (id === undefined || typeof method !== "string") return null;

  switch (method) {
    case "initialize": {
      const asked = String(params.protocolVersion ?? "");
      const protocolVersion = (PROTOCOL_VERSIONS as readonly string[]).includes(asked)
        ? asked
        : PROTOCOL_VERSIONS[PROTOCOL_VERSIONS.length - 1];
      return { jsonrpc: "2.0", id, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: server } };
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: tools().map((t) => ({ name: t.name, description: t.description, inputSchema: t.input.jsonSchema })),
        },
      };
    case "tools/call": {
      const tool = tools().find((t) => t.name === params.name);
      if (!tool) return failure(id, INVALID_PARAMS, `Unknown tool: ${String(params.name)}`);
      let args: unknown;
      try {
        args = tool.input.parse(params.arguments);
      } catch (err) {
        const text = `Invalid arguments for ${tool.name}: ${err instanceof Error ? err.message : err}`;
        return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }] } };
      }
      return { jsonrpc: "2.0", id, result: await tool.call(args) };
    }
    default:
      return failure(id, METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}
