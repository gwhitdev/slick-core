import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

export interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

/** Answers a request the server sends us (approvals); return undefined to reply "unhandled". */
export type ServerRequestHandler = (method: string, params: unknown) => Promise<unknown>;

/** Newline-delimited JSON-RPC 2.0 over a child's stdio, as `codex app-server` speaks it (APP-37). */
export class CodexRpc {
  #nextId = 1;
  #pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; method: string }>();
  #listeners = new Set<(m: RpcMessage) => void>();
  #closed = false;
  readonly #stdin: Writable;
  readonly #onRequest: ServerRequestHandler;
  readonly #log: (line: string) => void;

  constructor(stdio: { stdin: Writable; stdout: Readable }, onRequest: ServerRequestHandler, log: (l: string) => void) {
    this.#stdin = stdio.stdin;
    this.#onRequest = onRequest;
    this.#log = log;
    createInterface({ input: stdio.stdout }).on("line", (line) => this.#onLine(line));
    stdio.stdout.on("close", () => this.fail(new Error("Codex app-server exited")));
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.#closed) return Promise.reject(new Error(`${method}: Codex app-server is not running`));
    const id = this.#nextId++;
    const p = new Promise<T>((resolve, reject) =>
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject, method }),
    );
    this.#write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    return p;
  }

  notify(method: string, params?: unknown): void {
    this.#write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  }

  onNotification(fn: (m: RpcMessage) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  /** Rejects everything still waiting, e.g. when the process dies. */
  fail(err: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const p of this.#pending.values()) p.reject(err);
    this.#pending.clear();
    for (const l of [...this.#listeners]) l({ method: "rpc/closed", params: { message: err.message } });
  }

  #write(msg: object): void {
    if (this.#closed) return;
    this.#stdin.write(`${JSON.stringify(msg)}\n`);
  }

  async #onLine(line: string): Promise<void> {
    let msg: RpcMessage;
    try {
      msg = JSON.parse(line) as RpcMessage;
    } catch {
      this.#log(`[codex] ${line.slice(0, 300)}`);
      return;
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.#pending.get(msg.id as number);
      if (!p) return;
      this.#pending.delete(msg.id as number);
      if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
      else p.resolve(msg.result);
      return;
    }
    if (msg.id !== undefined && msg.method) {
      try {
        const result = await this.#onRequest(msg.method, msg.params);
        if (result === undefined) {
          this.#write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unhandled ${msg.method}` } });
        } else this.#write({ jsonrpc: "2.0", id: msg.id, result });
      } catch (err) {
        this.#write({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: (err as Error).message } });
      }
      return;
    }
    for (const l of [...this.#listeners]) l(msg);
  }
}
