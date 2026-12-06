import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { accessJwt } from "../access";
import { seedAgent, seedChannels } from "../helpers";

const BASE = "https://slick.example.workers.dev";
const AGENT = "slick_control-test-agent-0000000000000000000000";
let human: Record<string, string>;

async function api(method: string, path: string, body?: unknown, headers = human) {
  const res = await exports.default.fetch(
    new Request(`${BASE}/api${path}`, {
      method,
      headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
  return { status: res.status, body: await res.json<any>() };
}

async function socket(channel: string) {
  const res = await exports.default.fetch(
    new Request(`${BASE}/ws/channels/${channel}`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${AGENT}` },
    }),
  );
  const ws = res.webSocket!;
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

beforeAll(async () => {
  human = { "Cf-Access-Jwt-Assertion": await accessJwt({ email: "pause.owner@example.com" }) };
  await seedAgent("m_ctl", "ctl", AGENT);
  await seedChannels("ctl-a", "ctl-b");
});

describe("global pause", () => {
  it("starts unpaused and tells sockets so on connect", async () => {
    expect((await api("GET", "/control")).body).toMatchObject({ paused: false });
    const next = await socket("ctl-a");
    expect(await next("control")).toMatchObject({ type: "control", paused: false });
  });

  it("lets a human pause everything, pushes it to every channel, and audits it", async () => {
    const a = await socket("ctl-a");
    const b = await socket("ctl-b");
    await a("control");
    await b("control");
    const res = await api("POST", "/control", { paused: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ paused: true, by: expect.any(String), at: expect.any(String) });
    expect(await a("control")).toMatchObject({ paused: true });
    expect(await b("control")).toMatchObject({ paused: true });
    const audit = await env.DB.prepare("SELECT action FROM audit_log WHERE action = 'control.pause'").first();
    expect(audit).toBeTruthy();

    const late = await socket("ctl-a");
    expect(await late("control")).toMatchObject({ paused: true });

    await api("POST", "/control", { paused: false });
    expect(await a("control")).toMatchObject({ paused: false });
  });

  it("does not let agents pause or resume", async () => {
    const res = await api("POST", "/control", { paused: true }, { Authorization: `Bearer ${AGENT}` });
    expect(res.status).toBe(403);
  });

  it("rejects a body without a boolean", async () => {
    expect((await api("POST", "/control", { paused: "yes" })).status).toBe(400);
  });
});
