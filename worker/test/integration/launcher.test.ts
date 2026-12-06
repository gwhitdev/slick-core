import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { accessJwt } from "../access";
import { seedAgent, seedChannels } from "../helpers";

// Launchers (APP-65): a process on someone's PC that starts and stops runners when a person asks in Slick.
const BASE = "https://slick.example.workers.dev";
const LAUNCHER = "slick_launcher-test-token-000000000000000000000";
const LAUNCHER_2 = "slick_launcher-test-token-222222222222222222222";
const AGENT = "slick_launcher-test-agent-0000000000000000000000";
let human: Record<string, string>;

async function api(method: string, path: string, headers: Record<string, string> = human) {
  const res = await exports.default.fetch(new Request(`${BASE}/api${path}`, { method, headers }));
  return { status: res.status, body: await res.json<any>() };
}

type Next = (type: string) => Promise<any>;

function listen(ws: WebSocket): Next {
  const frames: any[] = [];
  const waiters: Array<() => void> = [];
  ws.addEventListener("message", (e) => {
    frames.push(JSON.parse(e.data as string));
    for (const w of waiters.splice(0)) w();
  });
  ws.accept();
  return async (type: string) => {
    for (;;) {
      const i = frames.findIndex((f) => f.type === type);
      if (i >= 0) return frames.splice(i, 1)[0];
      await new Promise<void>((r) => waiters.push(r));
    }
  };
}

async function upgrade(path: string, token: string | null) {
  return exports.default.fetch(
    new Request(`${BASE}${path}`, {
      headers: { Upgrade: "websocket", ...(token ? { Authorization: `Bearer ${token}` } : human) },
    }),
  );
}

async function launcher(token = LAUNCHER) {
  const res = await upgrade("/ws/launcher", token);
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  const next = listen(ws);
  const state = (agents: { handle: string; running: boolean }[], host = "TEST-PC") =>
    ws.send(JSON.stringify({ type: "launcher.state", host, agents }));
  return { ws, next, state };
}

const settle = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 50; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("never settled");
};

beforeAll(async () => {
  human = { "Cf-Access-Jwt-Assertion": await accessJwt({ email: "launch.owner@example.com" }) };
  await seedAgent("m_launchpc", "launchpc", LAUNCHER, "launcher");
  await seedAgent("m_launchpc2", "launchpc2", LAUNCHER_2, "launcher");
  await seedAgent("m_lagent", "lagent", AGENT);
  await seedChannels("launch-a");
});

describe("/ws/launcher", () => {
  it("only lets launcher members connect", async () => {
    expect((await upgrade("/ws/launcher", AGENT)).status).toBe(403);
    expect((await upgrade("/ws/launcher", null)).status).toBe(403);
    expect((await upgrade("/ws/launcher", "slick_nope-000000000000000000000000000000000")).status).toBe(401);
  });

  it("greets the launcher and lists it with what it can start", async () => {
    const l = await launcher();
    expect(await l.next("ready")).toMatchObject({ member: { id: "m_launchpc", handle: "launchpc" } });
    l.state([{ handle: "lagent", running: false }]);
    await settle(async () => (await api("GET", "/launchers")).body.launchers.length === 1);
    expect((await api("GET", "/launchers")).body.launchers).toEqual([
      { id: "m_launchpc", handle: "launchpc", host: "TEST-PC", agents: [{ handle: "lagent", running: false }] },
    ]);
    l.ws.close();
    await settle(async () => (await api("GET", "/launchers")).body.launchers.length === 0);
  });

  it("pushes launcher changes to every channel", async () => {
    const res = await upgrade("/ws/channels/launch-a", AGENT);
    const channel = listen(res.webSocket!);
    const l = await launcher();
    await l.next("ready");
    l.state([{ handle: "lagent", running: true }]);
    for (;;) {
      const f = await channel("launchers");
      if (f.launchers.length === 1) {
        expect(f.launchers[0]).toMatchObject({ host: "TEST-PC", agents: [{ handle: "lagent", running: true }] });
        break;
      }
    }
    l.ws.close();
    for (;;) if ((await channel("launchers")).launchers.length === 0) break;
  });

  it("rejects bad frames without dropping the launcher", async () => {
    const l = await launcher();
    await l.next("ready");
    l.ws.send(JSON.stringify({ type: "launcher.state", host: "pc", agents: [{ handle: "Bad!", running: 1 }] }));
    expect((await l.next("error")).error).toMatch(/handle/);
    l.state([]);
    await settle(async () => (await api("GET", "/launchers")).body.launchers.length === 1);
    l.ws.close();
    await settle(async () => (await api("GET", "/launchers")).body.launchers.length === 0);
  });

  it("a second connection from the same launcher replaces the first", async () => {
    const first = await launcher();
    await first.next("ready");
    const closed = new Promise<number>((r) => first.ws.addEventListener("close", (e) => r(e.code)));
    const second = await launcher();
    await second.next("ready");
    expect(await closed).toBe(4009);
    second.ws.close();
  });
});

describe("POST /api/agents/:handle/start|stop", () => {
  it("sends a person's Start and Stop to the launcher that has the agent, and audits them", async () => {
    const other = await launcher(LAUNCHER_2);
    await other.next("ready");
    other.state([{ handle: "someone-else", running: false }]);
    const l = await launcher();
    await l.next("ready");
    l.state([{ handle: "lagent", running: false }]);
    await settle(async () => (await api("GET", "/launchers")).body.launchers.length === 2);

    expect(await api("POST", "/agents/lagent/start")).toEqual({ status: 202, body: { ok: true, host: "TEST-PC" } });
    const cmd = await l.next("launcher.command");
    expect(cmd).toMatchObject({ action: "start", agent: "lagent" });
    expect(cmd.by).toMatch(/^m_/);

    expect((await api("POST", "/agents/lagent/stop")).status).toBe(202);
    expect(await l.next("launcher.command")).toMatchObject({ action: "stop", agent: "lagent" });

    const audit = await env.DB.prepare(
      "SELECT action, target FROM audit_log WHERE action IN ('agent.start', 'agent.stop') AND target = 'lagent' ORDER BY id",
    ).all();
    expect(audit.results.map((r: any) => r.action)).toEqual(["agent.start", "agent.stop"]);
    l.ws.close();
    other.ws.close();
    await settle(async () => (await api("GET", "/launchers")).body.launchers.length === 0);
  });

  it("says so when no launcher online has the agent", async () => {
    const res = await api("POST", "/agents/lagent/start");
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: "no_launcher" });
    expect((await api("POST", "/agents/Bad!/start")).status).toBe(400);
    expect((await api("POST", "/agents/lagent/restart")).status).toBe(404);
  });

  it("is for people only", async () => {
    const res = await api("POST", "/agents/lagent/start", { Authorization: `Bearer ${AGENT}` });
    expect(res.status).toBe(403);
  });
});
