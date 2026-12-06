// APP-63 spike: local runner <-> Worker WebSocket round-trip.
// Usage: node spike.mjs <auth|roundtrip|reconnect|hibernate|ports|watch> [args]
// Tokens come from ~/.slick/<handle>.token and are never printed.
// Results are appended to results.jsonl.

import { appendFileSync, readFileSync } from "node:fs";
import { request } from "node:https";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { ChannelConnection } from "./runner.mjs";

const HERE = import.meta.dirname;
const HOST = "slick-agents.<your-subdomain>.workers.dev";
const CHANNEL = process.env.SPIKE_CHANNEL ?? "runner-spike";
const token = (handle) => readFileSync(join(homedir(), ".slick", `${handle}.token`), "utf8").trim();
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function record(scenario, data) {
  const row = { at: new Date().toISOString(), scenario, ...data };
  appendFileSync(join(HERE, "results.jsonl"), JSON.stringify(row) + "\n");
  console.log("\n=== RESULT ===\n" + JSON.stringify(row, null, 2));
}

async function open(handle, opts = {}) {
  const conn = new ChannelConnection({ channel: CHANNEL, token: token(handle), log: (m) => log(`[${handle}]`, m), ...opts });
  const ready = conn.next("ready");
  conn.connect();
  return { conn, ready: await ready };
}

/** Raw upgrade attempt, to see the HTTP status the server answers with. */
function upgradeStatus(headers, path = `/ws/channels/${CHANNEL}`) {
  return new Promise((resolve) => {
    const req = request({
      host: HOST,
      path,
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers },
    });
    req.on("upgrade", (res, socket) => (socket.destroy(), resolve(res.statusCode)));
    req.on("response", (res) => (res.resume(), resolve(res.statusCode)));
    req.on("error", (e) => resolve(`error: ${e.message}`));
    req.end();
  });
}

// ---------- scenarios ----------

async function auth() {
  const cases = {
    noToken: await upgradeStatus({}),
    badToken: await upgradeStatus({ Authorization: "Bearer slick_wrong-token-000000000000000000000000000" }),
    foreignOrigin: await upgradeStatus({ Authorization: `Bearer ${token("claude")}`, Origin: "https://evil.example" }),
    badChannel: await upgradeStatus({ Authorization: `Bearer ${token("claude")}` }, "/ws/channels/Not%20Valid!"),
    otherPath: await upgradeStatus({ Authorization: `Bearer ${token("claude")}` }, "/ws/other"),
    validToken: await upgradeStatus({ Authorization: `Bearer ${token("claude")}` }),
  };
  const expected = { noToken: 401, badToken: 401, foreignOrigin: 403, badChannel: 400, otherPath: 404, validToken: 101 };
  const pass = Object.entries(expected).every(([k, v]) => cases[k] === v);
  record("auth", { pass, cases, expected });
}

// The runner (as @claude) waits for an @claude mention posted by someone else
// (@codex, over its own socket) and replies; we time trigger -> reply.
async function roundtrip(n = "5") {
  const runner = await open("claude");
  let replies = 0;
  runner.conn.addEventListener("message.created", (e) => {
    const m = e.detail.message;
    if (m.authorId !== runner.ready.member.id && m.mentions.includes(runner.ready.member.handle)) {
      runner.conn.send({ type: "post", body: `ack seq ${m.seq} (from local runner)` });
      replies++;
    }
  });

  const trigger = await open("codex");
  const timings = [];
  for (let i = 0; i < Number(n); i++) {
    const sentAt = performance.now();
    const reply = new Promise((resolve) => {
      const on = (e) => {
        const m = e.detail.message;
        if (m.authorId === runner.ready.member.id && m.body.startsWith("ack")) {
          trigger.conn.removeEventListener("message.created", on);
          resolve(m);
        }
      };
      trigger.conn.addEventListener("message.created", on);
    });
    trigger.conn.send({ type: "post", body: `@claude ping ${i + 1}` });
    const m = await Promise.race([reply, sleep(15_000).then(() => null)]);
    timings.push(m ? Math.round(performance.now() - sentAt) : null);
    log(`round ${i + 1}: ${timings.at(-1)}ms`);
  }
  runner.conn.close();
  trigger.conn.close();
  const ok = timings.filter((t) => t !== null);
  record("roundtrip", {
    pass: ok.length === timings.length,
    runnerMember: runner.ready.member,
    triggerMember: trigger.ready.member,
    timingsMs: timings,
    medianMs: ok.sort((a, b) => a - b)[Math.floor(ok.length / 2)] ?? null,
    replies,
  });
}

// Drop the runner's socket, post while it is away, and check it resumes the gap.
async function reconnect() {
  const runner = await open("claude");
  const other = await open("codex");
  const before = runner.conn.lastSeq;

  runner.conn.dropForTest();
  await runner.conn.next("disconnected");
  other.conn.send({ type: "post", body: "while you were away 1" });
  await other.conn.next("posted");
  other.conn.send({ type: "post", body: "while you were away 2" });
  const second = await other.conn.next("posted");

  const backlog = await runner.conn.next("backlog", 40_000);
  const bodies = backlog.messages.map((m) => m.body);
  runner.conn.close();
  other.conn.close();
  record("reconnect", {
    pass: bodies.includes("while you were away 1") && bodies.includes("while you were away 2") && runner.conn.lastSeq === second.seq,
    lastSeqBeforeDrop: before,
    lastSeqAfterResume: runner.conn.lastSeq,
    reconnects: runner.conn.reconnects,
    backlog: bodies,
  });
}

// Idle the socket and see whether the Durable Object was evicted (instance id
// changes) while the socket stayed open. Auto-response pings must not wake it.
async function hibernate(...idleSeconds) {
  const idles = idleSeconds.length ? idleSeconds.map(Number) : [15, 60];
  const { conn, ready } = await open("claude", { keepAliveMs: 0 });
  const checks = [];
  let disconnected = false;
  conn.addEventListener("disconnected", () => (disconnected = true));
  for (const s of idles) {
    log(`idle ${s}s (one auto-response ping half way)...`);
    await sleep((s * 1000) / 2);
    const pong = conn.next("pong", 10_000);
    conn.send("ping");
    const gotPong = await pong.then(() => true, () => false);
    await sleep((s * 1000) / 2);
    conn.send({ type: "hello" });
    const hello = await conn.next("hello");
    checks.push({ idleSeconds: s, gotPong, instance: hello.instance, evicted: hello.instance !== ready.instance, startedAt: hello.startedAt });
    log(`after ${s}s: evicted=${checks.at(-1).evicted}`);
  }
  conn.close();
  record("hibernate", {
    pass: !disconnected && checks.every((c) => c.gotPong),
    firstInstance: ready.instance,
    socketStayedOpen: !disconnected,
    checks,
  });
}

// Show the runner holds only outbound connections and listens on nothing.
async function ports() {
  const { conn } = await open("claude");
  await sleep(1000);
  // No -p filter: the socket may be IPv6, which `-p TCP` leaves out.
  const out = execFileSync("netstat", ["-ano"], { encoding: "utf8" });
  const mine = out.split(/\r?\n/).filter((l) => l.trim().endsWith(` ${process.pid}`)).map((l) => l.trim().split(/\s+/));
  const listening = mine.filter((c) => c[3] === "LISTENING");
  // Record only the local port, not this PC's address.
  const port = (addr) => addr.slice(addr.lastIndexOf(":") + 1);
  const established = mine.filter((c) => c[3] === "ESTABLISHED").map((c) => ({ localPort: port(c[1]), remote: c[2] }));
  conn.close();
  record("ports", { pass: listening.length === 0 && established.length >= 1, pid: process.pid, listening: listening.length, established });
}

// Stay connected and log everything; used to watch what a deploy does to sockets.
async function watch(seconds = "120") {
  const { conn, ready } = await open("claude");
  const events = [];
  for (const t of ["disconnected", "ready", "backlog", "message.created"]) {
    conn.addEventListener(t, (e) => {
      const d = e.detail;
      events.push({ t: new Date().toISOString(), type: t, code: d.code, reason: d.reason, instance: d.instance, n: d.messages?.length });
      log(`[watch] ${t} ${JSON.stringify(events.at(-1))}`);
    });
  }
  await sleep(Number(seconds) * 1000);
  conn.close();
  record("watch", { firstInstance: ready.instance, reconnects: conn.reconnects, events });
}

const [scenario, ...args] = process.argv.slice(2);
const scenarios = { auth, roundtrip, reconnect, hibernate, ports, watch };
if (!scenarios[scenario]) {
  console.error(`Unknown scenario. One of: ${Object.keys(scenarios).join(", ")}`);
  process.exit(2);
}
await scenarios[scenario](...args);
process.exit(0);
