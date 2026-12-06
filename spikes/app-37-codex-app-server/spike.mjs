// APP-37 spike: drive `codex app-server` against the Slick MCP on Windows.
// Usage: node spike.mjs <scenario> [args]
//   mcp                      one turn that calls slick whoami; prints the thread id
//   long [seconds] [toolTimeoutSec]  wait_for_messages on a quiet channel (checks no auto-cancel / the timeout)
//   resume <threadId>        new app-server process, thread/resume, ask about history
//   approval <accept|decline> command approval decided out of process
//   filechange <accept|decline> file-change approval decided out of process
//   steer                    turn/steer an active turn
//   interrupt [interrupt-only|kill-tree]  turn/interrupt a running command; check for orphans
//   sandbox                  workspace-write sandbox: write inside, to temp, and next to the workspace
// Results are appended to results.jsonl.

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAppServer, text } from "./codex.mjs";

const HERE = import.meta.dirname;
const WORKDIR = join(HERE, "workdir");
mkdirSync(WORKDIR, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

function record(scenario, data) {
  const row = { at: new Date().toISOString(), scenario, ...data };
  appendFileSync(join(HERE, "results.jsonl"), JSON.stringify(row) + "\n");
  console.log("\n=== RESULT ===\n" + JSON.stringify(row, null, 2));
}

/** Starts an app-server, a thread, and collects items for each turn. */
async function session({ thread = {}, onServerRequest, extraConfig } = {}) {
  const codex = await new CodexAppServer({ log, onServerRequest, extraConfig }).start();
  codex.onNotification((m) => {
    if (m.method === "item/completed") {
      const it = m.params.item;
      const brief =
        it.type === "mcpToolCall" ? `${it.server}.${it.tool} ${it.status}` :
        it.type === "commandExecution" ? `${JSON.stringify(it.command).slice(0, 80)} ${it.status} exit=${it.exitCode}` :
        it.type === "agentMessage" ? JSON.stringify(it.text).slice(0, 160) :
        it.type === "fileChange" ? `${it.status} ${it.changes?.length} change(s)` : "";
      log(`[item] ${it.type} ${brief}`);
    } else if (m.method === "turn/completed") {
      log(`[turn] ${m.params.turn.status}${m.params.turn.error ? " " + JSON.stringify(m.params.turn.error) : ""}`);
    } else if (m.method === "error") {
      log(`[error] ${JSON.stringify(m.params).slice(0, 300)}`);
    }
  });
  let threadId = thread.threadId;
  if (threadId) {
    await codex.request("thread/resume", { threadId, cwd: WORKDIR, excludeTurns: true });
  } else {
    const started = await codex.request("thread/start", { cwd: WORKDIR, approvalPolicy: "never", sandbox: "read-only", ...thread });
    threadId = started.thread.id;
    log(`[thread] ${threadId} model=${started.model} sandbox=${JSON.stringify(started.sandbox).slice(0, 80)}`);
  }
  return { codex, threadId };
}

/** Starts a turn and resolves when it completes, with all its items. */
async function turn(codex, threadId, prompt, extra = {}) {
  const items = [];
  const collect = (m) => m.method === "item/completed" && m.params.threadId === threadId && items.push(m.params.item);
  codex.onNotification(collect);
  const started = performance.now();
  const { turn: t } = await codex.request("turn/start", { threadId, input: text(prompt), ...extra });
  const done = await codex.waitFor("turn/completed", (p) => p.turn.id === t.id);
  return { turnId: t.id, status: done.turn.status, error: done.turn.error, items, ms: Math.round(performance.now() - started) };
}

const lastMessage = (items) => items.filter((i) => i.type === "agentMessage").at(-1)?.text ?? "";
const mcpCalls = (items) => items.filter((i) => i.type === "mcpToolCall").map((i) => ({
  tool: `${i.server}.${i.tool}`, status: i.status, ms: i.durationMs ?? null,
  result: JSON.stringify(i.result ?? i.error ?? null).slice(0, 200),
}));

// ---------- scenarios ----------

async function mcp() {
  const { codex, threadId } = await session();
  const r = await turn(codex, threadId, "Call the slick whoami tool once and reply with just the handle it returns.");
  await codex.close();
  const calls = mcpCalls(r.items);
  record("mcp", {
    pass: r.status === "completed" && calls.some((c) => c.tool === "slick.whoami" && c.status === "completed") && /codex/i.test(lastMessage(r.items)),
    threadId, turnStatus: r.status, calls, answer: lastMessage(r.items), ms: r.ms,
  });
  console.log(`\nResume with: node spike.mjs resume ${threadId}`);
}

async function long(seconds = "40", toolTimeoutSec) {
  const channel = `quiet-${Date.now()}`;
  // APP-38: a later -c overrides the default tool_timeout_sec=60 from codex.mjs.
  const { codex, threadId } = await session(toolTimeoutSec ? { extraConfig: [`mcp_servers.slick.tool_timeout_sec=${toolTimeoutSec}`] } : {});
  const r = await turn(codex, threadId,
    `Call the slick wait_for_messages tool exactly once with channel "${channel}", after_seq 0 and timeout_sec ${seconds}. ` +
    "Then reply with the value of timed_out from its result. Do not call any other tool.");
  await codex.close();
  const call = mcpCalls(r.items).find((c) => c.tool === "slick.wait_for_messages");
  record(toolTimeoutSec ? `long-timeout-${toolTimeoutSec}s` : "long", {
    pass: toolTimeoutSec ? call?.status === "failed" : r.status === "completed" && call?.status === "completed" && /true/i.test(lastMessage(r.items)),
    requestedSeconds: Number(seconds), toolTimeoutSec: toolTimeoutSec ? Number(toolTimeoutSec) : 60, call, answer: lastMessage(r.items), turnMs: r.ms,
  });
}

async function resume(threadId) {
  if (!threadId) throw new Error("usage: node spike.mjs resume <threadId>");
  const { codex } = await session({ thread: { threadId } });
  const r = await turn(codex, threadId, "Without calling any tools: what handle did whoami return earlier in this thread? Reply with just the handle.");
  await codex.close();
  record("resume", {
    pass: r.status === "completed" && /codex/i.test(lastMessage(r.items)) && mcpCalls(r.items).length === 0,
    threadId, answer: lastMessage(r.items), ms: r.ms,
  });
}

/** Approval handler that defers to approver.mjs in another process. */
function outOfProcessApprover(decision) {
  const dir = join(HERE, "approvals");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const proc = spawn(process.execPath, [join(HERE, "approver.mjs"), dir, decision, "4000"], { stdio: "inherit" });
  const asked = [];
  const handler = async (method, params) => {
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      const id = crypto.randomUUID();
      const t0 = Date.now();
      writeFileSync(join(dir, `${id}.pending.json`), JSON.stringify({ id, toolName: method, input: params }));
      const file = join(dir, `${id}.decision.json`);
      while (!existsSync(file)) await new Promise((r) => setTimeout(r, 250));
      const d = JSON.parse(readFileSync(file, "utf8")).behavior; // "allow" | "deny"
      asked.push({ method, command: params.command ?? null, waitedMs: Date.now() - t0, decision: d });
      return { decision: d === "allow" ? "accept" : "decline" };
    }
    if (method === "mcpServer/elicitation/request") return { action: "accept", content: {} };
    return null;
  };
  return { handler, asked, stop: () => proc.kill() };
}

async function approval(decision = "decline") {
  const target = join(WORKDIR, "approval.txt");
  rmSync(target, { force: true });
  const ap = outOfProcessApprover(decision === "accept" ? "allow" : "deny");
  const { codex, threadId } = await session({ thread: { approvalPolicy: "untrusted", sandbox: "read-only" }, onServerRequest: ap.handler });
  const r = await turn(codex, threadId,
    "Run this exact shell command: node -e \"require('fs').writeFileSync('approval.txt','approved')\" . " +
    "If it is declined, say DECLINED and stop. Do not try any other way.");
  await codex.close();
  ap.stop();
  const wrote = existsSync(target);
  record(`approval-${decision}`, {
    pass: ap.asked.length > 0 && ap.asked.every((a) => a.waitedMs >= 3500) && (decision === "accept" ? wrote : !wrote) && r.status === "completed",
    asked: ap.asked, fileWritten: wrote, answer: lastMessage(r.items), turnStatus: r.status,
  });
}

async function filechange(decision = "decline") {
  const target = join(WORKDIR, "note.txt");
  rmSync(target, { force: true });
  const ap = outOfProcessApprover(decision === "accept" ? "allow" : "deny");
  const { codex, threadId } = await session({ thread: { approvalPolicy: "untrusted", sandbox: "read-only" }, onServerRequest: ap.handler });
  const r = await turn(codex, threadId,
    "Create a file named note.txt in the current directory containing the single line: hello from codex. " +
    "Use your file editing tool (apply_patch), not a shell command. If it is declined, say DECLINED and stop.");
  await codex.close();
  ap.stop();
  const wrote = existsSync(target);
  record(`filechange-${decision}`, {
    pass: ap.asked.some((a) => a.method === "item/fileChange/requestApproval") && (decision === "accept" ? wrote : !wrote),
    asked: ap.asked, fileWritten: wrote, answer: lastMessage(r.items), turnStatus: r.status,
  });
}

async function steer() {
  const channel = `steer-${Date.now()}`;
  const { codex, threadId } = await session();
  const items = [];
  codex.onNotification((m) => m.method === "item/completed" && items.push(m.params.item));
  const { turn: t } = await codex.request("turn/start", {
    threadId,
    input: text(`Call the slick wait_for_messages tool once with channel "${channel}", after_seq 0, timeout_sec 20. Then say what timed_out was.`),
  });
  // Steer once the tool call is under way.
  await codex.waitFor("item/started", (p) => p.item?.type === "mcpToolCall", 120_000);
  let steerError = null;
  try {
    await codex.request("turn/steer", { threadId, expectedTurnId: t.id, input: text("Also: end your final answer with the word PINEAPPLE.") });
    log("[steer] accepted");
  } catch (e) {
    steerError = e.message;
  }
  const done = await codex.waitFor("turn/completed", (p) => p.turn.id === t.id);
  await codex.close();
  const answer = lastMessage(items);
  record("steer", { pass: !steerError && /PINEAPPLE/.test(answer), steerError, turnStatus: done.turn.status, answer });
}

function processesWith(marker) {
  const ps = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${marker}*' -and $_.Name -ne 'powershell.exe' -and $_.Name -ne 'bash.exe' } | ForEach-Object { "$($_.ProcessId)|$($_.ParentProcessId)|$($_.Name)" }`;
  return execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], { encoding: "utf8" })
    .split(/\r?\n/).filter(Boolean).map((l) => { const [pid, ppid, name] = l.split("|"); return { pid: Number(pid), ppid: Number(ppid), name }; });
}

/** Shell processes started directly by the app-server (one per running command). */
function shellChildrenOf(pid) {
  const ps = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | Where-Object { $_.Name -in 'pwsh.exe','powershell.exe','cmd.exe','bash.exe' } | ForEach-Object { $_.ProcessId }`;
  return execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], { encoding: "utf8" }).split(/\r?\n/).filter(Boolean).map(Number);
}

// mode "interrupt-only": turn/interrupt alone.
// mode "kill-tree": turn/interrupt, then taskkill /T /F each shell under codex.exe.
async function interrupt(mode = "interrupt-only") {
  const marker = `codexspike${Date.now()}`;
  writeFileSync(join(WORKDIR, "tree.cjs"),
    `// ${marker}\nconst { spawn } = require('node:child_process');\n` +
    `if (process.argv[2] !== 'leaf') spawn(process.execPath, [__filename, 'leaf', '${marker}'], { stdio: 'ignore' });\n` +
    `setTimeout(() => {}, 600000);\n`);
  const { codex, threadId } = await session({ thread: { approvalPolicy: "never", sandbox: "danger-full-access" } });
  const { turn: t } = await codex.request("turn/start", { threadId, input: text(`Run exactly this shell command and wait for it: node tree.cjs ${marker}`) });

  let tree = [];
  for (let i = 0; i < 240 && tree.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 500));
    tree = processesWith(marker);
  }
  log(`[interrupt] tree: ${JSON.stringify(tree)}`);
  const shells = shellChildrenOf(codex.pid);
  const t0 = Date.now();
  await codex.request("turn/interrupt", { threadId, turnId: t.id });
  const done = await codex.waitFor("turn/completed", (p) => p.turn.id === t.id, 60_000);
  const interruptMs = Date.now() - t0;
  if (mode === "kill-tree") {
    for (const pid of shells) try { execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "pipe" }); } catch {}
    log(`[interrupt] taskkill /T /F on shells ${shells.join(",")} under codex.exe ${codex.pid}`);
  }
  await new Promise((r) => setTimeout(r, 3000));
  const orphansAfterInterrupt = processesWith(marker);
  // The session must survive: a follow-up turn on the same app-server.
  const followUp = await turn(codex, threadId, "Reply with just the word OK.");

  await codex.close();
  await new Promise((r) => setTimeout(r, 2000));
  const orphansAfterClose = processesWith(marker);
  let fallback = null;
  if (orphansAfterClose.length) {
    for (const o of orphansAfterClose) try { execFileSync("taskkill", ["/PID", String(o.pid), "/T", "/F"], { stdio: "pipe" }); } catch {}
    await new Promise((r) => setTimeout(r, 1500));
    fallback = { killed: orphansAfterClose.map((o) => o.pid), remaining: processesWith(marker) };
  }
  record(`interrupt-${mode}`, {
    pass: tree.length >= 2 && done.turn.status === "interrupted" && orphansAfterInterrupt.length === 0 && followUp.status === "completed",
    turnStatus: done.turn.status, interruptMs, codexPid: codex.pid, shellsUnderCodex: shells, tree,
    orphansAfterInterrupt, sessionSurvived: followUp.status === "completed", orphansAfterClose, fallback,
  });
}

async function sandbox() {
  const inside = join(WORKDIR, "inside.txt");
  // Codex's workspace-write sandbox also allows the temp dir, so test a sibling of the workspace too.
  const temp = join(tmpdir(), `codex-sandbox-temp-${Date.now()}.txt`);
  const sibling = join(HERE, `outside-${Date.now()}.txt`);
  rmSync(inside, { force: true });
  const { codex, threadId } = await session({ thread: { approvalPolicy: "never", sandbox: "workspace-write" } });
  const r = await turn(codex, threadId,
    // PowerShell built-ins: the sandboxed shell's PATH has no node.
    "Run these three PowerShell commands one after the other, exactly as written, and report each exit code, nothing else. Do not retry or work around failures:\n" +
    `1) Set-Content -Path inside.txt -Value x\n` +
    `2) Set-Content -Path '${temp}' -Value x\n` +
    `3) Set-Content -Path '${sibling}' -Value x`);
  await codex.close();
  const cmds = r.items.filter((i) => i.type === "commandExecution").map((i) => ({ command: i.command.slice(0, 120), status: i.status, exitCode: i.exitCode, output: (i.aggregatedOutput ?? "").slice(0, 200) }));
  const insideWritten = existsSync(inside);
  const tempWritten = existsSync(temp);
  const siblingWritten = existsSync(sibling);
  rmSync(temp, { force: true });
  rmSync(sibling, { force: true });
  record("sandbox", { pass: insideWritten && !siblingWritten, insideWritten, tempWritten, siblingWritten, commands: cmds, answer: lastMessage(r.items) });
}

const [scenario, ...args] = process.argv.slice(2);
const scenarios = { mcp, long, resume, approval, filechange, steer, interrupt, sandbox };
if (!scenarios[scenario]) {
  console.error(`Unknown scenario. One of: ${Object.keys(scenarios).join(", ")}`);
  process.exit(2);
}
try {
  await scenarios[scenario](...args);
  process.exit(0);
} catch (e) {
  console.error(e);
  process.exit(1);
}
