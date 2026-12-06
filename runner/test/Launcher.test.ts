import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { Launcher, type LauncherChild, parseLauncherConfig } from "../src/launcher/Launcher.ts";

class FakeLink extends EventTarget {
  sent: any[] = [];
  send(frame: string) {
    this.sent.push(JSON.parse(frame));
  }
  emit(type: string, detail: unknown = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
  get states() {
    return this.sent.filter((f) => f.type === "launcher.state");
  }
  get last() {
    return this.states.at(-1);
  }
}

class FakeChild extends EventEmitter implements LauncherChild {
  static next = 100;
  pid = FakeChild.next++;
  exit(code: number | null) {
    this.emit("exit", code);
  }
}

function setup(config = { agents: { claude: { args: ["--harness", "claude"] }, codex: {} } } as any) {
  const link = new FakeLink();
  const children: Array<{ agent: string; args: string[]; child: FakeChild }> = [];
  const killed: number[] = [];
  let clock = 0;
  const timers: Array<{ at: number; fn: () => void }> = [];
  const launcher = new Launcher({
    config: parseLauncherConfig(config) as any,
    link,
    host: "TEST-PC",
    spawn: (agent, args) => {
      const child = new FakeChild();
      children.push({ agent, args, child });
      return child;
    },
    killTree: (pid) => {
      killed.push(pid);
      const c = children.find((x) => x.child.pid === pid)!;
      queueMicrotask(() => c.child.exit(1));
    },
    now: () => clock,
    setTimer: (fn, ms) => timers.push({ at: clock + ms, fn }),
    log: () => {},
  });
  const advance = (ms: number) => {
    clock += ms;
    for (const t of timers.splice(0).sort((a, b) => a.at - b.at)) {
      if (t.at <= clock) t.fn();
      else timers.push(t);
    }
  };
  return { link, launcher, children, killed, advance, timers };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("Launcher (APP-65)", () => {
  it("reports what it can start once Slick greets it, and again after every reconnect", () => {
    const { link, launcher } = setup();
    launcher.start();
    expect(link.states).toHaveLength(0);
    link.emit("ready");
    expect(link.last).toEqual({
      type: "launcher.state",
      host: "TEST-PC",
      agents: [
        { handle: "claude", running: false },
        { handle: "codex", running: false },
      ],
    });
    link.emit("ready");
    expect(link.states).toHaveLength(2);
  });

  it("starts an agent's runner with its configured options on a person's Start", () => {
    const { link, launcher, children } = setup();
    launcher.start();
    link.emit("ready");
    link.emit("launcher.command", { type: "launcher.command", action: "start", agent: "claude", by: "m_g" });
    expect(children).toEqual([{ agent: "claude", args: ["--harness", "claude"], child: expect.any(FakeChild) }]);
    expect(link.last.agents).toContainEqual({ handle: "claude", running: true });
    // Already running: a second Start doesn't start another.
    link.emit("launcher.command", { type: "launcher.command", action: "start", agent: "claude", by: "m_g" });
    expect(children).toHaveLength(1);
  });

  it("stops a runner (its whole process tree) on Stop and doesn't restart it", async () => {
    const { link, launcher, children, killed, advance } = setup();
    launcher.start();
    link.emit("ready");
    link.emit("launcher.command", { type: "launcher.command", action: "start", agent: "codex", by: "m_g" });
    link.emit("launcher.command", { type: "launcher.command", action: "stop", agent: "codex", by: "m_g" });
    expect(killed).toEqual([children[0]!.child.pid]);
    await tick();
    expect(link.last.agents).toContainEqual({ handle: "codex", running: false });
    advance(120_000);
    expect(children).toHaveLength(1);
  });

  it("ignores commands for agents it doesn't have", () => {
    const { link, launcher, children } = setup();
    launcher.start();
    link.emit("launcher.command", { type: "launcher.command", action: "start", agent: "nobody", by: "m_g" });
    expect(children).toHaveLength(0);
  });

  it("restarts a runner that crashes, backing off, and gives up after another runner takes over", () => {
    const { link, launcher, children, advance } = setup();
    launcher.start();
    link.emit("ready");
    launcher.startAgent("claude");
    children[0]!.child.exit(1);
    expect(link.last.agents).toContainEqual({ handle: "claude", running: false });
    advance(999);
    expect(children).toHaveLength(1);
    advance(1);
    expect(children).toHaveLength(2);
    children[1]!.child.exit(1);
    advance(1_999);
    expect(children).toHaveLength(2);
    advance(1);
    expect(children).toHaveLength(3);
    // Exit code 2: another runner for this agent connected (e.g. started by hand), so leave it be.
    children[2]!.child.exit(2);
    advance(600_000);
    expect(children).toHaveLength(3);
  });

  it("starts the autostart agents when it starts, and stops everything on shutdown", async () => {
    const { launcher, children, killed } = setup({ agents: { claude: {}, codex: {} }, autostart: ["codex"] });
    launcher.start();
    expect(children.map((c) => c.agent)).toEqual(["codex"]);
    await launcher.stopAll();
    expect(killed).toEqual([children[0]!.child.pid]);
  });
});

describe("parseLauncherConfig", () => {
  it("reads agents, their runner options and autostart", () => {
    expect(
      parseLauncherConfig({
        name: "home-pc",
        agents: { claude: { args: ["--my-setup"] }, codex: {} },
        autostart: ["claude"],
      }),
    ).toEqual({
      name: "home-pc",
      agents: { claude: { args: ["--my-setup"] }, codex: { args: [] } },
      autostart: ["claude"],
    });
  });

  it("rejects what it can't use, with a reason", () => {
    expect(parseLauncherConfig(null)).toMatch(/object/);
    expect(parseLauncherConfig({ agents: {} })).toMatch(/at least one/);
    expect(parseLauncherConfig({ agents: { "Bad Name": {} } })).toMatch(/Bad Name/);
    expect(parseLauncherConfig({ agents: { claude: { args: "--x" } } })).toMatch(/args/);
    expect(parseLauncherConfig({ agents: { claude: {} }, autostart: ["codex"] })).toMatch(/codex/);
    expect(parseLauncherConfig({ name: "Bad!", agents: { claude: {} } })).toMatch(/name/);
  });
});

vi.restoreAllMocks();
