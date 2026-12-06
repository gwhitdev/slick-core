import { describe, expect, it } from "vitest";
import { AgentToken } from "../../src/domain/member/AgentToken";

describe("AgentToken", () => {
  it("generates unique, prefixed tokens", () => {
    const a = AgentToken.generate();
    const b = AgentToken.generate();
    expect(a.value).toMatch(/^slick_[A-Za-z0-9_-]{43}$/);
    expect(a.value).not.toBe(b.value);
  });

  it("hashes to a stable 64-char hex sha256", async () => {
    const t = AgentToken.parse("slick_abc");
    const h1 = await t.hash();
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(await AgentToken.parse("slick_abc").hash()).toBe(h1);
  });

  it("parses a Bearer authorization header", () => {
    expect(AgentToken.fromAuthorizationHeader("Bearer slick_xyz")?.value).toBe("slick_xyz");
    expect(AgentToken.fromAuthorizationHeader("bearer slick_xyz")?.value).toBe("slick_xyz");
  });

  it.each([null, "", "Basic abc", "Bearer ", "Bearer not-a-slick-token"])(
    "returns null for unusable header %j",
    (header) => {
      expect(AgentToken.fromAuthorizationHeader(header)).toBeNull();
    },
  );
});
