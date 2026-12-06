// APP-38: measure Worker CPU and wall time per request type with `wrangler tail`
// while driving a small realistic workload (MCP calls + one WebSocket session).
// Usage: node probe.mjs   (needs ~/.slick/codex.token and wrangler login)
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ChannelConnection } from "../app-63-runner-ws/runner.mjs";

const HERE = import.meta.dirname;
const WORKER_DIR = join(HERE, "..", "..", "worker");
const MCP_URL = "https://slick-agents.<your-subdomain>.workers.dev/mcp";
const TOKEN = readFileSync(join(homedir(), ".slick", "codex.token"), "utf8").trim();
// A registered channel (MCP tools only serve channels in D1): see README.
const CHANNEL = "probe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tail(script) {
  const events = [];
  const proc = spawn("npx", ["wrangler", "tail", script, "--format", "json"], { cwd: WORKER_DIR, shell: true, windowsHide: true });
  // wrangler prints one pretty-printed JSON object per event; collect by brace depth.
  let buf = "", depth = 0;
  proc.stdout.on("data", (d) => {
    for (const ch of d.toString()) {
      if (depth === 0 && ch !== "{") continue;
      buf += ch;
      if (ch === "{") depth++;
      if (ch === "}" && --depth === 0) {
        try { events.push(JSON.parse(buf)); } catch {}
        buf = "";
      }
    }
  });
  let err = "";
  proc.stderr.on("data", (d) => (err += d));
  return { events, proc, err: () => err };
}

let id = 0;
async function mcp(method, params) {
  const t0 = Date.now();
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const body = await res.text();
  const json = body.startsWith("{") ? JSON.parse(body) : JSON.parse(body.split("\n").find((l) => l.startsWith("data:")).slice(5));
  if (json.error) throw new Error(`${method}: ${json.error.message}`);
  return { ms: Date.now() - t0, result: json.result };
}
const call = (name, args = {}) => mcp("tools/call", { name, arguments: args });

const tails = [tail("slick"), tail("slick-agents")];
await sleep(12_000); // let both tails connect

const client = [];
client.push(["initialize", (await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "app38", version: "0" } })).ms]);
client.push(["tools/list", (await mcp("tools/list", {})).ms]);
for (let i = 0; i < 5; i++) client.push(["whoami", (await call("whoami")).ms]);
for (let i = 0; i < 5; i++) client.push(["post_message", (await call("post_message", { channel: CHANNEL, text: `probe ${i}` })).ms]);
client.push(["wait_for_messages 10s", (await call("wait_for_messages", { channel: CHANNEL, after_seq: 1e6, timeout_sec: 10 })).ms]);

const ws = new ChannelConnection({ channel: CHANNEL, token: TOKEN, keepAliveMs: 0 }).connect();
await ws.next("ready");
for (let i = 0; i < 10; i++) {
  const t0 = Date.now();
  ws.send({ type: "post", body: `ws probe ${i}` });
  await ws.next("posted");
  client.push(["ws post", Date.now() - t0]);
}
ws.close?.();
await sleep(15_000); // tail delivers events a few seconds late
for (const t of tails) t.proc.kill();
spawn("taskkill", ["/PID", String(tails[0].proc.pid), "/T", "/F"]);
spawn("taskkill", ["/PID", String(tails[1].proc.pid), "/T", "/F"]);

const rows = tails.flatMap((t, i) => t.events.map((e) => ({
  script: e.scriptName ?? ["slick", "slick-agents"][i],
  kind: e.event?.request ? `${e.event.request.method} ${new URL(e.event.request.url).pathname.replace(CHANNEL, ":ch")}` : e.eventType ?? Object.keys(e.event ?? {}).join(","),
  entrypoint: e.entrypoint ?? null,
  outcome: e.outcome,
  cpuTime: e.cpuTime ?? null,
  wallTime: e.wallTime ?? null,
})));
const summary = {};
for (const r of rows) {
  const k = `${r.script} | ${r.entrypoint ?? "-"} | ${r.kind}`;
  const s = (summary[k] ??= { n: 0, cpu: [], wall: [], outcomes: {} });
  s.n++;
  if (r.cpuTime !== null) s.cpu.push(r.cpuTime);
  if (r.wallTime !== null) s.wall.push(r.wallTime);
  s.outcomes[r.outcome] = (s.outcomes[r.outcome] ?? 0) + 1;
}
const stat = (a) => (a.length ? { max: Math.max(...a), median: a.sort((x, y) => x - y)[Math.floor(a.length / 2)] } : null);
const out = Object.fromEntries(Object.entries(summary).map(([k, s]) => [k, { n: s.n, cpuMs: stat(s.cpu), wallMs: stat(s.wall), outcomes: s.outcomes }]));
const mcpCpu = rows.filter((r) => r.script === "slick" && r.kind === "POST /mcp").map((r) => r.cpuTime);
const row = { at: new Date().toISOString(), clientMs: client, tailEvents: rows.length, mcpCpuInOrder: mcpCpu, perRequest: out, sampleKeys: Object.keys(tails[0].events[0] ?? {}) };
appendFileSync(join(HERE, "results.jsonl"), JSON.stringify(row) + "\n");
console.log(JSON.stringify(row, null, 2));
if (!rows.length) console.log("tail stderr:", tails.map((t) => t.err()).join("\n").slice(0, 800));
process.exit(0);
