import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Harness sessions are reused per agent, channel thread and working folder. */
export function sessionKey(k: { agent: string; channel: string; threadRootSeq: number; cwd: string }): string {
  return `${k.agent}|${k.channel}#${k.threadRootSeq}|${k.cwd}`;
}

interface Entry {
  sessionId: string;
  updatedAt: string;
}

/** A small JSON file mapping session keys to harness session ids (e.g. ~/.slick/sessions.json). */
export class SessionStore {
  readonly #file: string;
  #entries: Record<string, Entry>;

  constructor(file: string) {
    this.#file = file;
    this.#entries = SessionStore.#load(file);
  }

  get(key: string): string | null {
    return this.#entries[key]?.sessionId ?? null;
  }

  set(key: string, sessionId: string): void {
    this.#entries[key] = { sessionId, updatedAt: new Date().toISOString() };
    mkdirSync(dirname(this.#file), { recursive: true });
    const tmp = `${this.#file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.#entries, null, 2), { mode: 0o600 });
    renameSync(tmp, this.#file);
  }

  static #load(file: string): Record<string, Entry> {
    try {
      const data = JSON.parse(readFileSync(file, "utf8"));
      return typeof data === "object" && data !== null ? data : {};
    } catch {
      return {};
    }
  }
}
