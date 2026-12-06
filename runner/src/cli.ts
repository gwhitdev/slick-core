#!/usr/bin/env node
// Slick runner: node src/cli.ts <agent> [--channels general,dev] [--harness echo|claude|codex] [--cwd <dir>]
//   [--url wss://…] [--model m] [--max-turns n] [--max-budget-usd x] [--timeout-min n]
//   [--max-runs-per-hour n] [--max-agent-turns n] [--worktrees]
//   Claude only: [--my-setup] (your own settings, plugins, MCP servers and claude.ai connectors, in auto mode)
//   Codex only: [--codex-path codex.exe] [--sandbox workspace-write|read-only] [--codex-rates in,cached,out]
//   (USD per million tokens; with rates set, --max-budget-usd is enforced from Codex's token counts)
// Reads the agent's token from ~/.slick/<agent>.token. One run at a time per agent.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AgentRunner } from "./AgentRunner.ts";
import { ChannelConnection, DEFAULT_URL } from "./ChannelConnection.ts";
import { ClaudeHarness } from "./harness/ClaudeHarness.ts";
import { CodexHarness, type CodexRates } from "./harness/CodexHarness.ts";
import { EchoHarness, type Harness } from "./harness/Harness.ts";
import { SessionStore } from "./SessionStore.ts";
import { Worktrees } from "./Worktrees.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    channels: { type: "string", default: "general" },
    harness: { type: "string", default: "echo" },
    cwd: { type: "string", default: process.cwd() },
    url: { type: "string", default: DEFAULT_URL },
    model: { type: "string" },
    "max-turns": { type: "string", default: "30" },
    "max-budget-usd": { type: "string", default: "2" },
    "timeout-min": { type: "string", default: "20" },
    "max-runs-per-hour": { type: "string", default: "30" },
    "max-agent-turns": { type: "string", default: "4" },
    "codex-path": { type: "string" },
    sandbox: { type: "string", default: "workspace-write" },
    "codex-rates": { type: "string" },
    worktrees: { type: "boolean", default: false },
    "my-setup": { type: "boolean", default: false },
  },
});
const agent = positionals[0];
if (!agent || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(agent)) {
  console.error("Usage: node src/cli.ts <agent> [--channels a,b] [--harness echo] [--cwd dir] [--url wss://…]");
  process.exit(1);
}

const slickDir = join(homedir(), ".slick");
const token = readFileSync(join(slickDir, `${agent}.token`), "utf8").trim();
const mcpUrl = `${values.url.replace(/^ws/, "http")}/mcp`;
const num = (name: string, raw: string) => {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    console.error(`--${name} must be a positive number`);
    process.exit(1);
  }
  return n;
};

const harnesses: Record<string, () => Harness> = {
  echo: () => new EchoHarness(),
  claude: () =>
    new ClaudeHarness({
      mcpUrl,
      slickToken: token,
      mySetup: values["my-setup"],
      ...(values.model ? { model: values.model } : {}),
      maxTurns: num("max-turns", values["max-turns"]),
      maxBudgetUsd: num("max-budget-usd", values["max-budget-usd"]),
      timeoutMs: num("timeout-min", values["timeout-min"]) * 60_000,
      log: console.log,
    }),
};
const rates = (raw: string | undefined): CodexRates | undefined => {
  if (!raw) return undefined;
  const [input, cachedInput, output] = raw.split(",").map((x) => num("codex-rates", x));
  if (input === undefined || cachedInput === undefined || output === undefined) {
    console.error("--codex-rates takes three numbers: input,cached-input,output (USD per million tokens)");
    process.exit(1);
  }
  return { input, cachedInput, output };
};
harnesses.codex = () => {
  if (values.sandbox !== "workspace-write" && values.sandbox !== "read-only") {
    console.error("--sandbox must be workspace-write or read-only");
    process.exit(1);
  }
  const codexRates = rates(values["codex-rates"]);
  return new CodexHarness({
    mcpUrl,
    slickToken: token,
    sandbox: values.sandbox,
    ...(values["codex-path"] ? { codexPath: values["codex-path"] } : {}),
    ...(values.model ? { model: values.model } : {}),
    ...(codexRates ? { rates: codexRates } : {}),
    maxTurns: num("max-turns", values["max-turns"]),
    maxBudgetUsd: num("max-budget-usd", values["max-budget-usd"]),
    timeoutMs: num("timeout-min", values["timeout-min"]) * 60_000,
    log: console.log,
  });
};
const makeHarness = harnesses[values.harness];
if (!makeHarness) {
  console.error(`Unknown harness "${values.harness}". Available: ${Object.keys(harnesses).join(", ")}`);
  process.exit(1);
}

const runner = new AgentRunner({
  agent,
  harness: makeHarness(),
  cwd: resolve(values.cwd),
  sessions: new SessionStore(join(slickDir, "sessions.json")),
  maxRunsPerHour: num("max-runs-per-hour", values["max-runs-per-hour"]),
  loop: { maxAgentTurns: num("max-agent-turns", values["max-agent-turns"]) },
  worktrees: values.worktrees ? new Worktrees({ log: console.log }) : null,
  log: console.log,
});

// Identifies this process: if another runner for the same agent connects, Slick
// closes our sockets and we exit, so one mention never runs twice.
const runnerId = crypto.randomUUID();

const connections = values.channels
  .split(",")
  .map((c) => c.trim())
  .filter(Boolean)
  .map((channel) => {
    const conn = new ChannelConnection({ channel, token, baseUrl: values.url, runnerId, log: console.log });
    conn.addEventListener("replaced", () => {
      console.error(`#${channel}: another runner for @${agent} connected, so this one is stopping.`);
      runner.cancelAll();
      for (const c of connections) c.close();
      process.exit(2);
    });
    runner.attach(conn);
    conn.addEventListener("ready", (e) => {
      const { member, lastSeq } = (e as CustomEvent).detail;
      console.log(`#${channel}: online as @${member.handle} (lastSeq ${lastSeq})`);
    });
    conn.addEventListener("error", (e) => console.log(`#${channel}: ${(e as CustomEvent).detail.error}`));
    return conn.connect();
  });

let stopping = false;
process.on("SIGINT", async () => {
  if (stopping) process.exit(1);
  stopping = true;
  console.log("stopping: cancelling the active run (Ctrl+C again to force)");
  runner.cancelAll();
  await runner.idle();
  for (const conn of connections) conn.close();
  process.exit(0);
});
