import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { accessJwt } from "../access";

describe("HTTP interface", () => {
  it("GET /api/health reports D1 and Durable Objects as ok", async () => {
    const res = await exports.default.fetch("https://slick.test/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, d1: "ok", durableObjects: "ok" });
  });

  it("asks for credentials before revealing whether a route exists", async () => {
    const res = await exports.default.fetch("https://slick.test/api/nope");
    expect(res.status).toBe(401);
  });

  it("returns 404 JSON for unknown API routes once signed in", async () => {
    const res = await exports.default.fetch("https://slick.test/api/nope", {
      headers: { "Cf-Access-Jwt-Assertion": await accessJwt() },
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });
});
