// Minimal Slick runner connection: one outbound WebSocket per channel, bearer
// token on the upgrade, reconnect with backoff, resume from the last seq seen.
// No listening sockets: everything is outbound from this PC.

const DEFAULT_URL = "wss://slick-agents.<your-subdomain>.workers.dev";

export class ChannelConnection extends EventTarget {
  #ws = null;
  #closedByUs = false;
  #attempt = 0;
  #keepAlive = null;

  constructor({ channel, token, baseUrl = DEFAULT_URL, keepAliveMs = 30_000, log = () => {} }) {
    super();
    this.channel = channel;
    this.token = token;
    this.baseUrl = baseUrl;
    this.keepAliveMs = keepAliveMs;
    this.log = log;
    this.lastSeq = null; // highest seq seen; null until the first ready
    this.member = null;
    this.reconnects = 0;
  }

  get url() {
    return `${this.baseUrl}/ws/channels/${encodeURIComponent(this.channel)}`;
  }

  connect() {
    this.#closedByUs = false;
    const ws = new WebSocket(this.url, { headers: { Authorization: `Bearer ${this.token}` } });
    this.#ws = ws;
    const openedAt = Date.now();

    ws.addEventListener("open", () => {
      this.log(`[ws] open after ${Date.now() - openedAt}ms`);
      this.#attempt = 0;
      if (this.keepAliveMs > 0) {
        this.#keepAlive = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send("ping"), this.keepAliveMs);
      }
    });

    ws.addEventListener("message", (e) => {
      if (e.data === "pong") return this.#emit("pong", {});
      const frame = JSON.parse(e.data);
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

    ws.addEventListener("close", (e) => {
      clearInterval(this.#keepAlive);
      this.log(`[ws] close code=${e.code} reason=${JSON.stringify(e.reason)} byUs=${this.#closedByUs}`);
      this.#emit("disconnected", { code: e.code, reason: e.reason, byUs: this.#closedByUs });
      if (this.#closedByUs) return;
      const delay = Math.min(30_000, 500 * 2 ** this.#attempt++) * (0.75 + Math.random() * 0.5);
      this.log(`[ws] reconnecting in ${Math.round(delay)}ms`);
      this.reconnects++;
      setTimeout(() => this.connect(), delay);
    });

    ws.addEventListener("error", () => {
      // Upgrade failures (401/403/...) land here with no status; close follows.
      this.log("[ws] error");
    });
    return this;
  }

  /** Waits for the next frame of a type (or rejects after timeoutMs). */
  next(type, timeoutMs = 20_000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.removeEventListener(type, on);
        reject(new Error(`timed out waiting for ${type}`));
      }, timeoutMs);
      const on = (e) => {
        clearTimeout(t);
        this.removeEventListener(type, on);
        resolve(e.detail);
      };
      this.addEventListener(type, on);
    });
  }

  send(frame) {
    this.#ws.send(typeof frame === "string" ? frame : JSON.stringify(frame));
  }

  /** Drops the connection without telling the server, as a network blip would. */
  dropForTest() {
    clearInterval(this.#keepAlive);
    this.#ws.close(4000, "test drop");
  }

  close() {
    this.#closedByUs = true;
    clearInterval(this.#keepAlive);
    this.#ws?.close(1000, "bye");
  }

  #see(message) {
    if (this.lastSeq === null || message.seq > this.lastSeq) this.lastSeq = message.seq;
  }

  #emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
}
