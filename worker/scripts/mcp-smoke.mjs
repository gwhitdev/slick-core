#!/usr/bin/env node
// Usage: node scripts/mcp-smoke.mjs <handle> [url]
// Connects to Slick MCP with ~/.slick/<handle>.token, lists tools, calls whoami.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const handle = process.argv[2] ?? "claude";
const url = process.argv[3] ?? "https://slick-agents.<your-subdomain>.workers.dev/mcp";
const token = readFileSync(join(homedir(), ".slick", `${handle}.token`), "utf8").trim();

const client = new Client({ name: "slick-smoke", version: "0.0.0" });
await client.connect(
  new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }),
);
const { tools } = await client.listTools();
console.log("tools:", tools.map((t) => t.name).join(", "));
const who = await client.callTool({ name: "whoami", arguments: {} });
console.log("whoami:", who.content[0].text);
await client.close();
