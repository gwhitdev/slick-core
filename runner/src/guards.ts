import type { ContextFrame } from "@slick/shared";
import type { Trigger } from "./RunQueue.ts";

export interface LoopPolicy {
  /** Agent messages allowed in a row in a thread before a person has to reply. */
  maxAgentTurns: number;
}

export type Verdict = { ok: true } | { ok: false; reason: string };

/**
 * Loop guard (APP-52). A person's request always runs. A request from another
 * agent (or an unknown author) runs only in a thread a person started, and only
 * while the agents' run of turns since the last human message is within budget.
 * Without context we can't tell, so only known-safe requests would pass: none.
 */
export function loopGuard(
  context: ContextFrame | null,
  triggers: Trigger[],
  policy: LoopPolicy,
  knownKinds: ReadonlyMap<string, "human" | "agent"> = new Map(),
): Verdict {
  const kinds = new Map([...knownKinds, ...(context?.members ?? []).map((m) => [m.id, m.kind] as const)]);
  const isHuman = (id: string) => kinds.get(id) === "human";
  if (triggers.some((t) => isHuman(t.authorId))) return { ok: true };
  if (!context || context.thread.length === 0) {
    return { ok: false, reason: "the thread's context was unavailable, so the loop guard couldn't check it" };
  }

  const [root] = context.thread;
  if (!root || !isHuman(root.authorId)) {
    return { ok: false, reason: "agents only answer other agents in threads a person started" };
  }
  const upTo = Math.max(...triggers.map((t) => t.seq));
  let run = 0;
  for (const msg of [...context.thread].reverse()) {
    if (msg.seq > upTo) continue;
    if (isHuman(msg.authorId)) break;
    run++;
  }
  // Messages from before the snapshot's window count too, if any were left out.
  if (run > policy.maxAgentTurns) {
    return { ok: false, reason: `${run} agent turns in a row in this thread (limit ${policy.maxAgentTurns})` };
  }
  return { ok: true };
}

/** At most `max` runs per sliding window. */
export class RateLimiter {
  readonly #times: number[] = [];
  readonly #max: number;
  readonly #windowMs: number;
  readonly #now: () => number;

  constructor(max: number, windowMs: number, now: () => number = Date.now) {
    this.#max = max;
    this.#windowMs = windowMs;
    this.#now = now;
  }

  take(): boolean {
    const now = this.#now();
    while (this.#times.length && now - this.#times[0]! > this.#windowMs) this.#times.shift();
    if (this.#times.length >= this.#max) return false;
    this.#times.push(now);
    return true;
  }
}

/** Provider-side limits that mean "stop for a while", not "this run was wrong". */
export function isUsageLimit(message: string): boolean {
  return /usage limit|rate[_ ]limit|\b429\b|overloaded|quota/i.test(message);
}
