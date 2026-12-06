import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { accessJwt } from "../access";
import { seedAgent } from "../helpers";

const BASE = "https://slick.example.workers.dev";
const AGENT_TOKEN = "slick_access-test-agent-000000000000000000000";

const get = (path: string, headers: Record<string, string> = {}, base = BASE) =>
  exports.default.fetch(new Request(`${base}${path}`, { headers: { Host: new URL(base).host, ...headers } }));

beforeAll(async () => {
  await seedAgent("m_access_agent", "access-agent", AGENT_TOKEN);
});

describe("human auth via Cloudflare Access", () => {
  it("rejects /api requests with no credentials", async () => {
    const res = await get("/api/me");
    expect(res.status).toBe(401);
  });

  it("keeps /api/health open", async () => {
    expect((await get("/api/health")).status).toBe(200);
  });

  it("creates a human member on first sign-in and reuses it after", async () => {
    const jwt = await accessJwt({ email: "first.timer@example.com" });
    const first = await get("/api/me", { "Cf-Access-Jwt-Assertion": jwt });
    expect(first.status).toBe(200);
    const me = (await first.json()) as { id: string; handle: string; kind: string };
    expect(me).toMatchObject({ handle: "first-timer", kind: "human" });

    const again = await get("/api/me", {
      "Cf-Access-Jwt-Assertion": await accessJwt({ email: "first.timer@example.com" }),
    });
    expect(((await again.json()) as { id: string }).id).toBe(me.id);

    const audit = await env.DB.prepare("SELECT action, target FROM audit_log WHERE target = ?").bind(me.id).all();
    expect(audit.results).toEqual([{ action: "member.create", target: me.id }]);
  });

  it("accepts the CF_Authorization cookie too", async () => {
    const res = await get("/api/me", { Cookie: `other=1; CF_Authorization=${await accessJwt()}` });
    expect(res.status).toBe(200);
  });

  it.each([
    ["the wrong audience", { aud: ["someone-else"] }],
    ["the wrong issuer", { iss: "https://evil.cloudflareaccess.com" }],
    ["an expired token", { exp: Math.floor(Date.now() / 1000) - 60 }],
    ["a token not valid yet", { nbf: Math.floor(Date.now() / 1000) + 600 }],
    ["no email", { email: undefined }],
  ])("rejects %s", async (_name, claims) => {
    const res = await get("/api/me", { "Cf-Access-Jwt-Assertion": await accessJwt(claims) });
    expect(res.status).toBe(401);
  });

  it("rejects a token signed with another key", async () => {
    const other = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const key = (await crypto.subtle.exportKey("jwk", other.privateKey)) as JsonWebKey;
    const res = await get("/api/me", { "Cf-Access-Jwt-Assertion": await accessJwt({}, { key }) });
    expect(res.status).toBe(401);
  });

  it("rejects a malformed token", async () => {
    expect((await get("/api/me", { "Cf-Access-Jwt-Assertion": "not.a.jwt" })).status).toBe(401);
  });
});

describe("agent auth on /api", () => {
  it("accepts a bearer token", async () => {
    const res = await get("/api/me", { Authorization: `Bearer ${AGENT_TOKEN}` });
    expect(await res.json()).toMatchObject({ id: "m_access_agent", kind: "agent" });
  });
});

describe("Origin checks on /api", () => {
  it("rejects a cross-site request even with valid credentials", async () => {
    const res = await get("/api/me", { "Cf-Access-Jwt-Assertion": await accessJwt(), Origin: "https://evil.example" });
    expect(res.status).toBe(403);
  });

  it("allows same-origin requests", async () => {
    const res = await get("/api/me", { "Cf-Access-Jwt-Assertion": await accessJwt(), Origin: BASE });
    expect(res.status).toBe(200);
  });
});

describe("local dev sign-in", () => {
  it("uses ACCESS_DEV_EMAIL on localhost only", async () => {
    const local = await get("/api/me", {}, "http://localhost:8787");
    expect(local.status).toBe(200);
    expect(await local.json()).toMatchObject({ handle: "dev", kind: "human" });
    expect((await get("/api/me")).status).toBe(401);
  });
});

describe("channel WebSockets for humans", () => {
  it("upgrades with an Access JWT and no bearer token", async () => {
    const res = await get("/ws/channels/access-ws", {
      Upgrade: "websocket",
      "Cf-Access-Jwt-Assertion": await accessJwt(),
    });
    expect(res.status).toBe(101);
    res.webSocket!.accept();
    res.webSocket!.close();
  });

  it("does not let humans report agent runs", async () => {
    const res = await get("/ws/channels/access-ws-run", {
      Upgrade: "websocket",
      "Cf-Access-Jwt-Assertion": await accessJwt(),
    });
    const ws = res.webSocket!;
    const errors: string[] = [];
    const got = new Promise<void>((resolve) =>
      ws.addEventListener("message", (e) => {
        const frame = JSON.parse(e.data as string);
        if (frame.type === "error") {
          errors.push(frame.error);
          resolve();
        }
      }),
    );
    ws.accept();
    ws.send(
      JSON.stringify({
        type: "run",
        run: { id: "r_human", status: "running", triggerSeq: 1, threadRootSeq: null, harness: "echo" },
      }),
    );
    await got;
    expect(errors[0]).toMatch(/agents/i);
    ws.close();
  });
});
