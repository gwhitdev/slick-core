// A minimal MCP server over stdio (newline-delimited JSON-RPC 2.0), just enough for a
// Claude Code channel (APP-57): initialize, ping, tools/list, tools/call, and
// notifications both ways. Hand-written so the bridge controls the protocol version:
// channels may not register on the newest revision (see docs/agents.md).
import type { Readable, Writable } from "node:stream";

/** Revisions we answer with, oldest first. A client asking for anything newer gets the last one. */
export const PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"] as const;

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface StdioMcpOptions {
  name: string;
  version: string;
  instructions?: string;
  capabilities: Record<string, unknown>;
  tools: ToolDefinition[];
  /** Runs a tool; the returned text is the result. Throwing makes a tool error. */
  callTool: (name: string, args: Record<string, unknown>) => Promise<string>;
  input?: Readable;
  output?: Writable;
  log?: (line: string) => void;
}

type Message = { jsonrpc: "2.0"; id?: string | number; method?: string; params?: Record<string, unknown> };

export class StdioMcp {
  readonly #opts: StdioMcpOptions;
  readonly #out: Writable;
  readonly #handlers = new Map<string, (params: Record<string, unknown>) => void>();

  constructor(opts: StdioMcpOptions) {
    this.#opts = opts;
    this.#out = opts.output ?? process.stdout;
    const input = opts.input ?? process.stdin;
    let buf = "";
    input.setEncoding?.("utf8");
    input.on("data", (chunk: string | Buffer) => {
      buf += String(chunk);
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) void this.#handle(line);
      }
    });
  }

  /** Sends a notification to the client. */
  notify(method: string, params: Record<string, unknown>): void {
    this.#write({ jsonrpc: "2.0", method, params });
  }

  onNotification(method: string, handler: (params: Record<string, unknown>) => void): void {
    this.#handlers.set(method, handler);
  }

  async #handle(line: string): Promise<void> {
    let msg: Message;
    try {
      msg = JSON.parse(line);
    } catch {
      this.#opts.log?.(`[mcp] ignoring a line that isn't JSON`);
      return;
    }
    if (typeof msg !== "object" || msg === null || typeof msg.method !== "string") return;
    const params = msg.params ?? {};
    if (msg.id === undefined) {
      this.#handlers.get(msg.method)?.(params);
      return;
    }
    const id = msg.id;
    switch (msg.method) {
      case "initialize": {
        const asked = String(params.protocolVersion ?? "");
        const protocolVersion = (PROTOCOL_VERSIONS as readonly string[]).includes(asked)
          ? asked
          : PROTOCOL_VERSIONS.at(-1);
        return this.#write({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: this.#opts.capabilities,
            serverInfo: { name: this.#opts.name, version: this.#opts.version },
            ...(this.#opts.instructions ? { instructions: this.#opts.instructions } : {}),
          },
        });
      }
      case "ping":
        return this.#write({ jsonrpc: "2.0", id, result: {} });
      case "tools/list":
        return this.#write({ jsonrpc: "2.0", id, result: { tools: this.#opts.tools } });
      case "tools/call": {
        const name = String(params.name ?? "");
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        try {
          const text = await this.#opts.callTool(name, args);
          return this.#write({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
        } catch (err) {
          const text = err instanceof Error ? err.message : String(err);
          return this.#write({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }] } });
        }
      }
      default:
        return this.#write({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
    }
  }

  #write(message: unknown): void {
    this.#out.write(`${JSON.stringify(message)}\n`);
  }
}
