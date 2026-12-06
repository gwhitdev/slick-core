// Minimal client for `codex app-server`: newline-delimited JSON-RPC over stdio.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const CODEX_EXE =
  process.env.CODEX_EXE ?? "codex";

/** `-c mcp_servers.<name>.enabled=false` for every configured server except Slick. */
function isolateMcpArgs() {
  const toml = readFileSync(join(homedir(), ".codex", "config.toml"), "utf8");
  const names = [...toml.matchAll(/^\[mcp_servers\.([A-Za-z0-9_-]+)\]\s*$/gm)].map((m) => m[1]);
  return names.filter((n) => n !== "slick").flatMap((n) => ["-c", `mcp_servers.${n}.enabled=false`]);
}

export class CodexAppServer {
  #nextId = 1;
  #pending = new Map();
  #listeners = new Set();

  constructor({ log = () => {}, onServerRequest, extraConfig = [] } = {}) {
    this.log = log;
    this.onServerRequest = onServerRequest ?? (async () => null);
    const token = readFileSync(join(homedir(), ".slick", "codex.token"), "utf8").trim();
    const args = [
      "app-server",
      ...isolateMcpArgs(),
      "-c", "mcp_servers.slick.tool_timeout_sec=60",
      // Codex asks before every MCP tool call unless the tool is pre-approved.
      // Read-only Slick tools are; post_message is left to the approval flow.
      "-c", 'mcp_servers.slick.tools.whoami.approval_mode="approve"',
      "-c", 'mcp_servers.slick.tools.wait_for_messages.approval_mode="approve"',
      ...extraConfig.flatMap((c) => ["-c", c]),
    ];
    this.proc = spawn(CODEX_EXE, args, {
      env: { ...process.env, SLICK_CODEX_TOKEN: token },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.pid = this.proc.pid;
    this.stderr = "";
    this.proc.stderr.on("data", (d) => (this.stderr += d));
    this.exited = new Promise((resolve) => this.proc.on("exit", (code) => resolve(code)));
    createInterface({ input: this.proc.stdout }).on("line", (line) => this.#onLine(line));
  }

  async start() {
    await this.request("initialize", { clientInfo: { name: "slick-spike", title: "Slick spike", version: "0.0.1" }, capabilities: null });
    this.notify("initialized");
    return this;
  }

  request(method, params) {
    const id = this.#nextId++;
    this.#write({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => this.#pending.set(id, { resolve, reject, method }));
  }

  notify(method, params) {
    this.#write({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
  }

  /** Resolves with the first notification matching method (and predicate). */
  waitFor(method, predicate = () => true, timeoutMs = 300_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => (this.#listeners.delete(l), reject(new Error(`timed out waiting for ${method}`))), timeoutMs);
      const l = (msg) => {
        if (msg.method === method && predicate(msg.params)) {
          clearTimeout(timer);
          this.#listeners.delete(l);
          resolve(msg.params);
        }
      };
      this.#listeners.add(l);
    });
  }

  onNotification(fn) {
    this.#listeners.add(fn);
  }

  async close() {
    this.proc.stdin.end();
    const code = await Promise.race([this.exited, new Promise((r) => setTimeout(() => r("timeout"), 5000))]);
    if (code === "timeout") this.proc.kill();
    return code;
  }

  #write(msg) {
    this.proc.stdin.write(JSON.stringify(msg) + "\n");
  }

  async #onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return this.log(`[codex] non-JSON: ${line.slice(0, 200)}`);
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.#pending.get(msg.id);
      this.#pending.delete(msg.id);
      if (!p) return;
      return msg.error ? p.reject(Object.assign(new Error(`${p.method}: ${msg.error.message}`), { rpc: msg.error })) : p.resolve(msg.result);
    }
    if (msg.id !== undefined && msg.method) {
      // Server -> client request (approvals, elicitations, ...).
      this.log(`[codex request] ${msg.method}`);
      try {
        const result = await this.onServerRequest(msg.method, msg.params);
        if (result === null) this.#write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unhandled ${msg.method}` } });
        else this.#write({ jsonrpc: "2.0", id: msg.id, result });
      } catch (e) {
        this.#write({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(e?.message ?? e) } });
      }
      return;
    }
    for (const l of [...this.#listeners]) l(msg);
  }
}

export const text = (t) => [{ type: "text", text: t, text_elements: [] }];
