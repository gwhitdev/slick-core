// APP-36 spike: drive the Claude Agent SDK against the Slick MCP on Windows.
// Usage: node spike.mjs <scenario> [args]
//   auth                 tiny run, no tools: proves the SDK can sign in
//   mcp                  calls mcp__slick__whoami, prints the session id
//   resume <sessionId>   resumes that session, asks about the earlier result
//   approval <allow|deny> canUseTool gate on post_message, decided out of process
//   limits               maxTurns and maxBudgetUsd stop the run
//   abort                aborts mid-Bash and checks for orphaned processes
//   long [sec] [toolTimeoutMs]  wait_for_messages on a quiet channel; optional MCP_TOOL_TIMEOUT (APP-38)
//
// Every run is capped by maxBudgetUsd. Results are appended to results.jsonl.

import { query } from "@anthropic-ai/claude-agent-sdk";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const SLICK_MCP_URL = "https://slick-agents.<your-subdomain>.workers.dev/mcp";
const HERE = import.meta.dirname;
const WORKDIR = join(HERE, "workdir"); // the agent's cwd; same cwd is needed for resume
mkdirSync(WORKDIR, { recursive: true });

// Prefers ~/.slick/claude.token (written by `npm run token`); falls back to
// SLICK_CLAUDE_TOKEN only if it looks like a real token.
function slickToken() {
  const file = join(homedir(), ".slick", "claude.token");
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  const env = process.env.SLICK_CLAUDE_TOKEN?.trim();
  if (env?.startsWith("slick_")) return env;
  throw new Error("No Slick token: create ~/.slick/claude.token or set SLICK_CLAUDE_TOKEN");
}

// Only the Slick server, nothing from user/project settings or .mcp.json.
function slickMcp() {
  return {
    slick: {
      type: "http",
      url: SLICK_MCP_URL,
      headers: { Authorization: `Bearer ${slickToken()}` },
      alwaysLoad: true,
    },
  };
}

function baseOptions(extra = {}) {
  return {
    cwd: WORKDIR,
    mcpServers: slickMcp(),
    strictMcpConfig: true,
    settingSources: [], // ignore ~/.claude settings, CLAUDE.md, hooks
    tools: [], // no built-in tools unless a scenario adds them
    allowedTools: ["mcp__slick__whoami"],
    permissionMode: "default", // keep approvals going through canUseTool
    maxTurns: 6,
    maxBudgetUsd: 0.5,
    stderr: (line) => process.stderr.write(`[cc] ${line}`),
    ...(process.env.SPIKE_DEBUG ? { debugFile: join(HERE, "debug.log") } : {}),
    ...extra,
  };
}

function record(scenario, data) {
  const row = { at: new Date().toISOString(), scenario, ...data };
  appendFileSync(join(HERE, "results.jsonl"), JSON.stringify(row) + "\n");
  console.log("\n=== RESULT ===\n" + JSON.stringify(row, null, 2));
}

// Runs one query and collects what we need from the message stream.
async function run(prompt, options, { onMessage } = {}) {
  const out = { sessionId: null, toolUses: [], text: "", result: null, mcp: null, started: Date.now() };
  const q = query({ prompt, options });
  try {
    await consume(q, out, onMessage);
  } catch (e) {
    // Error results (max turns, budget, ...) end the iterator with a throw.
    out.thrown = `${e.name}: ${e.message}`;
    console.log(`[thrown] ${out.thrown}`);
  }
  out.elapsedMs = Date.now() - out.started;
  delete out.started;
  return out;
}

async function consume(q, out, onMessage) {
  for await (const msg of q) {
    onMessage?.(msg, q);
    if (msg.type === "system" && msg.subtype === "init") {
      out.sessionId = msg.session_id;
      out.mcp = msg.mcp_servers;
      out.model = msg.model;
      console.log(`[init] session=${msg.session_id} model=${msg.model} mcp=${JSON.stringify(msg.mcp_servers)}`);
    } else if (msg.type === "assistant") {
      for (const block of msg.message.content) {
        if (block.type === "tool_use") {
          out.toolUses.push({ name: block.name, input: block.input, at: Date.now() });
          console.log(`[tool_use] ${block.name} ${JSON.stringify(block.input)}`);
        } else if (block.type === "text") {
          out.text += block.text;
          console.log(`[text] ${block.text}`);
        }
      }
    } else if (msg.type === "user") {
      const content = Array.isArray(msg.message.content) ? msg.message.content : [];
      for (const block of content) {
        if (block.type === "tool_result") {
          const text = Array.isArray(block.content) ? block.content.map((c) => c.text ?? "").join("") : String(block.content ?? "");
          console.log(`[tool_result${block.is_error ? " ERROR" : ""}] ${text.slice(0, 300)}`);
          const use = out.toolUses.at(-1);
          out.toolResults = [...(out.toolResults ?? []), { isError: !!block.is_error, text: text.slice(0, 300), ms: use ? Date.now() - use.at : null }];
        }
      }
    } else if (msg.type === "result") {
      out.result = {
        subtype: msg.subtype,
        isError: msg.is_error,
        numTurns: msg.num_turns,
        costUsd: msg.total_cost_usd,
        durationMs: msg.duration_ms,
        stopReason: msg.stop_reason,
      };
      console.log(`[result] ${msg.subtype} turns=${msg.num_turns} cost=$${msg.total_cost_usd}`);
    }
  }
}

// ---------- scenarios ----------

async function auth() {
  const r = await run("Reply with exactly: ok", baseOptions({ mcpServers: {}, allowedTools: [], maxTurns: 1 }));
  record("auth", { pass: r.result?.subtype === "success", ...r });
}

async function mcp() {
  const r = await run(
    "Call the Slick whoami tool once and tell me the handle it returns. Nothing else.",
    baseOptions(),
  );
  const called = r.toolUses.some((t) => t.name === "mcp__slick__whoami");
  const pass = called && r.result?.subtype === "success" && /claude/i.test(r.text);
  record("mcp", { pass, ...r });
  console.log(`\nResume with: node spike.mjs resume ${r.sessionId}`);
}

async function resume(sessionId) {
  if (!sessionId) throw new Error("usage: node spike.mjs resume <sessionId>");
  const r = await run(
    "Without calling any tools: what handle did whoami return earlier in this conversation? Answer with just the handle.",
    baseOptions({ resume: sessionId, allowedTools: [] }),
  );
  const pass = r.result?.subtype === "success" && /claude/i.test(r.text) && r.toolUses.length === 0;
  record("resume", { pass, resumedFrom: sessionId, sameSession: r.sessionId === sessionId, ...r });
}

// canUseTool writes a pending request to disk and blocks until a decision file
// appears. A separate process (approver.mjs) plays the human clicking Allow/Deny.
async function approval(decision = "deny") {
  if (!["allow", "deny"].includes(decision)) throw new Error("usage: node spike.mjs approval <allow|deny>");
  const dir = join(HERE, "approvals");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  const approver = spawn(process.execPath, [join(HERE, "approver.mjs"), dir, decision, "4000"], { stdio: "inherit" });
  const asked = [];

  const canUseTool = async (toolName, input, { signal }) => {
    const id = randomUUID();
    const askedAt = Date.now();
    writeFileSync(join(dir, `${id}.pending.json`), JSON.stringify({ id, toolName, input }));
    console.log(`[canUseTool] ${toolName} paused, waiting for decision ${id}`);
    const decisionFile = join(dir, `${id}.decision.json`);
    while (!existsSync(decisionFile)) {
      if (signal.aborted) return { behavior: "deny", message: "aborted", interrupt: true };
      await new Promise((r) => setTimeout(r, 250));
    }
    const d = JSON.parse(readFileSync(decisionFile, "utf8"));
    asked.push({ toolName, decision: d.behavior, waitedMs: Date.now() - askedAt });
    console.log(`[canUseTool] ${toolName} -> ${d.behavior} after ${Date.now() - askedAt}ms`);
    return d.behavior === "allow"
      ? { behavior: "allow", updatedInput: input }
      : { behavior: "deny", message: d.message ?? "Denied by the human in Slick." };
  };

  const r = await run(
    "Post the message 'APP-36 spike: approval round-trip test' to the Slick channel 'general' using post_message. " +
      "If the post is denied, say so in one sentence and stop.",
    baseOptions({ canUseTool, allowedTools: ["mcp__slick__whoami"] }), // post_message is NOT pre-allowed
  );
  approver.kill();

  const prompted = asked.some((a) => a.toolName === "mcp__slick__post_message");
  const waited = asked.every((a) => a.waitedMs >= 3500);
  const posted = (r.toolResults ?? []).some((t) => !t.isError && /"seq"/.test(t.text));
  const pass = prompted && waited && r.result?.subtype === "success" && (decision === "allow" ? posted : !posted);
  record(`approval-${decision}`, { pass, asked, posted, ...r });
}

async function limits() {
  // maxTurns: a task that needs several tool turns, capped at 1.
  const turns = await run(
    "Call the Slick whoami tool three separate times, one call per turn, then summarise.",
    baseOptions({ maxTurns: 1 }),
  );
  record("limits-maxTurns", { pass: turns.result?.subtype === "error_max_turns", ...turns });

  // maxBudgetUsd: a budget far below the cost of one model call.
  const budget = await run(
    "Call the Slick whoami tool, then write a 300-word story about it.",
    baseOptions({ maxBudgetUsd: 0.0001 }),
  );
  record("limits-maxBudgetUsd", { pass: budget.result?.subtype === "error_max_budget_usd", ...budget });
}

// Lists processes whose command line contains marker (via PowerShell CIM).
function processesWith(marker) {
  const ps = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${marker}*' -and $_.Name -ne 'powershell.exe' } | ForEach-Object { "$($_.ProcessId)|$($_.ParentProcessId)|$($_.Name)" }`;
  const outText = execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], { encoding: "utf8" });
  return outText.split(/\r?\n/).filter(Boolean).map((l) => {
    const [pid, ppid, name] = l.split("|");
    return { pid: Number(pid), ppid: Number(ppid), name };
  });
}

function childrenOf(pid) {
  const ps = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | ForEach-Object { "$($_.ProcessId)|$($_.Name)" }`;
  const outText = execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], { encoding: "utf8" });
  return outText.split(/\r?\n/).filter(Boolean).map((l) => {
    const [cpid, name] = l.split("|");
    return { pid: Number(cpid), name };
  });
}

async function abort(mode = "abort-only") {
  if (!["abort-only", "taskkill-first"].includes(mode)) throw new Error("usage: node spike.mjs abort [abort-only|taskkill-first]");
  const marker = `slickspike${Date.now()}`;
  // A command that leaves a 3-level tree: shell -> node -> node, all sleeping.
  writeFileSync(
    join(WORKDIR, "tree.cjs"),
    `// ${marker}\nconst { spawn } = require('node:child_process');\n` +
      `if (process.argv[2] !== 'leaf') spawn(process.execPath, [__filename, 'leaf', '${marker}'], { stdio: 'ignore' });\n` +
      `setTimeout(() => {}, 600000);\n`,
  );
  const cmd = `node tree.cjs ${marker}`;

  const controller = new AbortController();
  let abortedAt = null;
  let runDone = false;
  const sdkChildrenBefore = new Set(childrenOf(process.pid).map((c) => c.pid));

  const canUseTool = async (toolName, input) =>
    toolName === "Bash" && String(input.command ?? "").includes(marker)
      ? { behavior: "allow", updatedInput: { ...input, timeout: 600000 } }
      : { behavior: "deny", message: "Only the spike command is allowed." };

  const watcher = (async () => {
    // Wait until the marker processes exist, then abort.
    for (let i = 0; i < 240 && !controller.signal.aborted && !runDone; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const found = processesWith(marker);
      if (found.length >= 2) {
        console.log(`[abort] tree is up: ${JSON.stringify(found)}; mode=${mode}`);
        abortedAt = Date.now();
        if (mode === "taskkill-first") {
          // Kill Claude Code and everything under it while it is still alive.
          const cc = childrenOf(process.pid).filter((c) => c.name === "claude.exe" && !sdkChildrenBefore.has(c.pid));
          for (const c of cc) {
            try { execFileSync("taskkill", ["/PID", String(c.pid), "/T", "/F"], { stdio: "pipe" }); } catch {}
          }
          console.log(`[abort] taskkill /T /F on claude.exe ${cc.map((c) => c.pid).join(",")}`);
        }
        controller.abort();
        return found;
      }
    }
    return [];
  })();

  let r;
  let threw = null;
  try {
    r = await run(
      `Run exactly this Bash command and wait for it to finish: ${cmd}`,
      baseOptions({
        tools: ["Bash"],
        allowedTools: [],
        canUseTool,
        abortController: controller,
        mcpServers: {},
        maxTurns: 3,
      }),
    );
  } catch (e) {
    threw = `${e.name}: ${e.message}`;
    console.log(`[abort] query threw: ${threw}`);
  }
  runDone = true;
  const returnedMs = abortedAt ? Date.now() - abortedAt : null;
  const treeBefore = await watcher;

  // Give Windows a moment, then look for survivors.
  await new Promise((res) => setTimeout(res, 3000));
  const orphans = processesWith(marker);
  const sdkChildrenAfter = childrenOf(process.pid).filter((c) => !sdkChildrenBefore.has(c.pid) && c.name !== "powershell.exe");

  let fallback = null;
  if (orphans.length) {
    // The runner's fallback: kill each survivor's whole tree.
    for (const o of orphans) {
      try {
        execFileSync("taskkill", ["/PID", String(o.pid), "/T", "/F"], { stdio: "pipe" });
      } catch {}
    }
    await new Promise((res) => setTimeout(res, 1500));
    fallback = { killed: orphans.map((o) => o.pid), remaining: processesWith(marker) };
  }

  const pass = treeBefore.length >= 2 && orphans.length === 0;
  record(`abort-${mode}`, {
    pass,
    threw,
    returnedMsAfterAbort: returnedMs,
    treeBefore,
    orphans,
    leftoverSdkChildren: sdkChildrenAfter,
    fallback,
    ...(r ?? {}),
  });
}

const [scenario, ...args] = process.argv.slice(2);
// APP-38: how long Claude Code waits on a slow remote MCP tool call.
async function long(seconds = "45", toolTimeoutMs) {
  const channel = `quiet-${Date.now()}`;
  const r = await run(
    `Call the Slick wait_for_messages tool exactly once with channel "${channel}", after_seq 0, timeout_sec ${seconds}. ` +
      "Then reply with the value of timed_out, or the error text if the call failed. Do not call it again.",
    baseOptions({
      allowedTools: ["mcp__slick__wait_for_messages"],
      maxTurns: 3,
      ...(toolTimeoutMs ? { env: { ...process.env, MCP_TOOL_TIMEOUT: String(toolTimeoutMs) } } : {}),
    }),
  );
  const res = r.toolResults?.[0];
  record(toolTimeoutMs ? `long-timeout-${toolTimeoutMs}` : "long", {
    pass: toolTimeoutMs ? !!res?.isError : !!res && !res.isError && /"timed_out":true/.test(res.text),
    requestedSeconds: Number(seconds), toolTimeoutMs: toolTimeoutMs ? Number(toolTimeoutMs) : null, call: res, ...r,
  });
}

const scenarios = { auth, mcp, resume, approval, limits, abort, long };
if (!scenarios[scenario]) {
  console.error(`Unknown scenario. One of: ${Object.keys(scenarios).join(", ")}`);
  process.exit(2);
}
await scenarios[scenario](...args);
