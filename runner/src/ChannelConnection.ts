// One outbound WebSocket per channel: bearer token on the upgrade, reconnect with
// backoff, resume from the last seq seen. No listening sockets (APP-63 spike).
import { backoffDelay, type ClientFrame, type MessageDto, type ServerFrame } from "@slick/shared";

export { backoffDelay };

/** Override with --url or the SLICK_URL environment variable (your slick-agents gateway, wss://…). */
export const DEFAULT_URL = process.env.SLICK_URL ?? "ws://127.0.0.1:8787";

/** Minimal WebSocket surface we use; Node's global WebSocket satisfies it. */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
}
export type SocketFactory = (url: string, headers: Record<string, string>) => SocketLike;

const OPEN = 1;

export interface ChannelConnectionOptions {
  channel: string;
  token: string;
  baseUrl?: string;
  keepAliveMs?: number;
  socketFactory?: SocketFactory;
  random?: () => number;
  log?: (line: string) => void;
  /** Identifies this runner process; a different runner for the same agent replaces it. */
  runnerId?: string;
  /** Socket path instead of /ws/channels/<channel> (the launcher's /ws/launcher, APP-65). */
  path?: string;
}

/** Close code the server uses when another runner for the same agent connects. */
export const REPLACED = 4009;

type FrameType = ServerFrame["type"] | "pong" | "disconnected" | "replaced";

export class ChannelConnection extends EventTarget {
  readonly channel: string;
  /** Highest seq seen; null until the first `ready`. */
  lastSeq: number | null = null;
  member: { id: string; handle: string } | null = null;
  reconnects = 0;

  #ws: SocketLike | null = null;
  #closedByUs = false;
  #attempt = 0;
  #keepAlive: ReturnType<typeof setInterval> | undefined;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #opts: Required<Omit<ChannelConnectionOptions, "channel" | "runnerId" | "path">> & {
    runnerId?: string;
    path?: string;
  };

  constructor(opts: ChannelConnectionOptions) {
    super();
    this.channel = opts.channel;
    this.#opts = {
      token: opts.token,
      baseUrl: opts.baseUrl ?? DEFAULT_URL,
      keepAliveMs: opts.keepAliveMs ?? 30_000,
      socketFactory:
        opts.socketFactory ?? ((url, headers) => new WebSocket(url, { headers } as never) as unknown as SocketLike),
      random: opts.random ?? Math.random,
      log: opts.log ?? (() => {}),
      ...(opts.runnerId ? { runnerId: opts.runnerId } : {}),
      ...(opts.path ? { path: opts.path } : {}),
    };
  }

  get url(): string {
    return `${this.#opts.baseUrl}${this.#opts.path ?? `/ws/channels/${encodeURIComponent(this.channel)}`}`;
  }

  connect(): this {
    this.#closedByUs = false;
    const headers: Record<string, string> = { Authorization: `Bearer ${this.#opts.token}` };
    if (this.#opts.runnerId) headers["X-Slick-Runner"] = this.#opts.runnerId;
    const ws = this.#opts.socketFactory(this.url, headers);
    this.#ws = ws;

    ws.addEventListener("open", () => {
      this.#attempt = 0;
      if (this.#opts.keepAliveMs > 0) {
        this.#keepAlive = setInterval(() => ws.readyState === OPEN && ws.send("ping"), this.#opts.keepAliveMs);
      }
    });

    ws.addEventListener("message", (e: { data: unknown }) => {
      if (e.data === "pong") return this.#emit("pong", {});
      const frame = JSON.parse(String(e.data)) as ServerFrame;
      if (frame.type === "ready") {
        this.member = frame.member;
        const resumeFrom = this.lastSeq;
        if (resumeFrom === null) this.lastSeq = frame.lastSeq;
        else if (frame.lastSeq > resumeFrom) this.send({ type: "resume", afterSeq: resumeFrom });
      }
      if (frame.type === "message.created") this.#see(frame.message);
      if (frame.type === "backlog") for (const m of frame.messages) this.#see(m);
      this.#emit(frame.type, frame);
    });

    ws.addEventListener("close", (e: { code: number; reason: string }) => {
      clearInterval(this.#keepAlive);
      this.#opts.log(`[ws] close code=${e.code} byUs=${this.#closedByUs}`);
      this.#emit("disconnected", { code: e.code, reason: e.reason, byUs: this.#closedByUs });
      if (this.#closedByUs) return;
      if (e.code === REPLACED) {
        this.#closedByUs = true;
        this.#emit("replaced", { reason: e.reason });
        return;
      }
      const delay = backoffDelay(this.#attempt++, this.#opts.random);
      this.reconnects++;
      this.#reconnectTimer = setTimeout(() => this.connect(), delay);
    });

    // Upgrade failures (401/403) surface as error + close 1006 with no status.
    ws.addEventListener("error", () => this.#opts.log("[ws] error"));
    return this;
  }

  /** Resolves with the next frame of a type, or rejects after timeoutMs. */
  next<T = unknown>(type: FrameType, timeoutMs = 20_000): Promise<T> {
    return new Promise((resolve, reject) => {
      const on = (e: Event) => {
        clearTimeout(t);
        this.removeEventListener(type, on);
        resolve((e as CustomEvent<T>).detail);
      };
      const t = setTimeout(() => {
        this.removeEventListener(type, on);
        reject(new Error(`timed out waiting for ${type}`));
      }, timeoutMs);
      this.addEventListener(type, on);
    });
  }

  send(frame: ClientFrame | string): void {
    this.#ws?.send(typeof frame === "string" ? frame : JSON.stringify(frame));
  }

  close(): void {
    this.#closedByUs = true;
    clearInterval(this.#keepAlive);
    clearTimeout(this.#reconnectTimer);
    this.#ws?.close(1000, "bye");
  }

  #see(message: MessageDto): void {
    if (this.lastSeq === null || message.seq > this.lastSeq) this.lastSeq = message.seq;
  }

  #emit(type: FrameType, detail: unknown): void {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
}
