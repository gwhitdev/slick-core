// Starts and stops this PC's agent runners when a person asks in Slick (APP-65).
// Slick only ever names an agent; what runs is decided here, from launcher.json.
import { AGENT_HANDLE, type LauncherAgent, type LauncherServerFrame } from "@slick/shared";

export interface LauncherConfig {
  /** The launcher's own Slick member (its token is ~/.slick/<name>.token). */
  name: string;
  /** Agents this PC can run, with the runner options for each (after `cli.ts <agent>`). */
  agents: Record<string, { args: string[] }>;
  /** Agents to start as soon as the launcher starts. */
  autostart: string[];
}

export function parseLauncherConfig(raw: unknown): LauncherConfig | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "launcher.json must be a JSON object";
  const c = raw as Record<string, unknown>;
  const name = c.name ?? "launcher";
  if (typeof name !== "string" || !AGENT_HANDLE.test(name))
    return `name must be a Slick handle, not ${JSON.stringify(name)}`;
  if (typeof c.agents !== "object" || c.agents === null || Array.isArray(c.agents)) return "agents must be an object";
  const agents: LauncherConfig["agents"] = {};
  for (const [handle, a] of Object.entries(c.agents as Record<string, unknown>)) {
    if (!AGENT_HANDLE.test(handle)) return `"${handle}" is not an agent handle`;
    const args = (a as { args?: unknown } | null)?.args ?? [];
    if (!Array.isArray(args) || !args.every((x) => typeof x === "string"))
      return `${handle}: args must be a list of strings`;
    agents[handle] = { args: args as string[] };
  }
  if (Object.keys(agents).length === 0) return "agents must list at least one agent";
  const autostart = c.autostart ?? [];
  if (!Array.isArray(autostart)) return "autostart must be a list of agent handles";
  for (const h of autostart)
    if (typeof h !== "string" || !agents[h]) return `autostart: ${JSON.stringify(h)} is not in agents`;
  return { name, agents, autostart: autostart as string[] };
}

/** The process the launcher starts for an agent (a Node runner). */
export interface LauncherChild {
  readonly pid?: number | undefined;
  on(event: "exit", listener: (code: number | null) => void): unknown;
}

/** The connection to Slick's launcher hub (a ChannelConnection pointed at /ws/launcher). */
export interface LauncherLink extends EventTarget {
  send(frame: string): void;
}

export interface LauncherOptions {
  config: LauncherConfig;
  link: LauncherLink;
  host: string;
  spawn: (agent: string, args: string[]) => LauncherChild;
  killTree: (pid: number) => void;
  log?: (line: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
}

/** Exit code the runner uses when another runner for the same agent took over. */
export const RUNNER_REPLACED_EXIT = 2;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;
/** A runner that stayed up this long has its retry count reset. */
const HEALTHY_MS = 60_000;

interface Slot {
  child: LauncherChild | null;
  /** True while a person (or autostart) wants it running. */
  wanted: boolean;
  startedAt: number;
  failures: number;
  stopped: Promise<void> | null;
}

export class Launcher {
  readonly #o: Required<LauncherOptions>;
  readonly #slots = new Map<string, Slot>();

  constructor(opts: LauncherOptions) {
    this.#o = { log: () => {}, now: Date.now, setTimer: setTimeout, ...opts };
    for (const handle of Object.keys(opts.config.agents)) {
      this.#slots.set(handle, { child: null, wanted: false, startedAt: 0, failures: 0, stopped: null });
    }
  }

  start(): void {
    this.#o.link.addEventListener("ready", () => this.#report());
    this.#o.link.addEventListener("launcher.command", (e) => {
      const cmd = (e as CustomEvent<Extract<LauncherServerFrame, { type: "launcher.command" }>>).detail;
      if (!this.#slots.has(cmd.agent))
        return this.#o.log(`[launcher] no agent @${cmd.agent} here; ignoring ${cmd.action}`);
      this.#o.log(`[launcher] ${cmd.action} @${cmd.agent} (asked by ${cmd.by})`);
      if (cmd.action === "start") this.startAgent(cmd.agent);
      else void this.stopAgent(cmd.agent);
    });
    for (const handle of this.#o.config.autostart) this.startAgent(handle);
  }

  state(): LauncherAgent[] {
    return [...this.#slots].map(([handle, s]) => ({ handle, running: s.child !== null }));
  }

  startAgent(handle: string): void {
    const slot = this.#slots.get(handle);
    if (!slot) return;
    slot.wanted = true;
    if (slot.child) {
      this.#report();
      return;
    }
    this.#spawn(handle, slot);
  }

  /** Stops a runner and its process tree; resolves once it has exited. */
  stopAgent(handle: string): Promise<void> {
    const slot = this.#slots.get(handle);
    if (!slot) return Promise.resolve();
    slot.wanted = false;
    if (!slot.child) return Promise.resolve();
    if (slot.child.pid !== undefined) this.#o.killTree(slot.child.pid);
    return slot.stopped ?? Promise.resolve();
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.#slots.keys()].map((h) => this.stopAgent(h)));
  }

  #spawn(handle: string, slot: Slot): void {
    const args = this.#o.config.agents[handle]!.args;
    let child: LauncherChild;
    try {
      child = this.#o.spawn(handle, args);
    } catch (err) {
      this.#o.log(`[launcher] couldn't start @${handle}: ${err instanceof Error ? err.message : err}`);
      this.#retry(handle, slot);
      return;
    }
    slot.child = child;
    slot.startedAt = this.#o.now();
    let exited!: () => void;
    slot.stopped = new Promise((r) => {
      exited = r;
    });
    this.#o.log(`[launcher] started @${handle} (pid ${child.pid})`);
    child.on("exit", (code) => {
      if (slot.child !== child) return;
      slot.child = null;
      exited();
      this.#o.log(`[launcher] @${handle} exited (code ${code})`);
      this.#report();
      if (!slot.wanted) return;
      if (code === RUNNER_REPLACED_EXIT) {
        slot.wanted = false;
        return this.#o.log(`[launcher] another runner for @${handle} took over; not restarting it`);
      }
      if (this.#o.now() - slot.startedAt >= HEALTHY_MS) slot.failures = 0;
      this.#retry(handle, slot);
    });
    this.#report();
  }

  #retry(handle: string, slot: Slot): void {
    const delay = Math.min(FIRST_RETRY_MS * 2 ** slot.failures++, MAX_RETRY_MS);
    this.#o.log(`[launcher] restarting @${handle} in ${Math.round(delay / 1000)}s`);
    this.#o.setTimer(() => {
      if (slot.wanted && !slot.child) this.#spawn(handle, slot);
    }, delay);
  }

  #report(): void {
    try {
      this.#o.link.send(JSON.stringify({ type: "launcher.state", host: this.#o.host, agents: this.state() }));
    } catch {
      // Not connected; the next `ready` reports again.
    }
  }
}
