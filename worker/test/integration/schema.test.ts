import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { AgentToken } from "../../src/domain/member/AgentToken";
import { D1MemberRepository } from "../../src/infrastructure/D1MemberRepository";
import { seedAgent } from "../helpers";

const TOKEN = "slick_schema-test-token-0000000000000000000000";

const run = (sql: string, ...args: unknown[]) =>
  env.DB.prepare(sql)
    .bind(...args)
    .run();

describe("D1 schema", () => {
  it("finds a member by an active token and not by a revoked one", async () => {
    await seedAgent("m_schema", "schema", TOKEN);
    const repo = new D1MemberRepository(env.DB);
    const hash = await AgentToken.parse(TOKEN).hash();
    expect(await repo.findByTokenHash(hash)).toEqual({ id: "m_schema", handle: "schema", kind: "agent" });

    await run("UPDATE tokens SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE token_hash = ?", hash);
    expect(await repo.findByTokenHash(hash)).toBeNull();
  });

  it("does not let two tokens share a hash", async () => {
    await seedAgent("m_dup", "dup", "slick_dup-token-000000000000000000000000000000");
    const hash = await AgentToken.parse("slick_dup-token-000000000000000000000000000000").hash();
    await expect(
      run("INSERT INTO tokens (id, member_id, token_hash) VALUES ('t_x', 'm_dup', ?)", hash),
    ).rejects.toThrow(/UNIQUE/);
  });

  it("gives members a JSON config defaulting to {}", async () => {
    await seedAgent("m_cfg", "cfg", "slick_cfg-token-000000000000000000000000000000");
    const row = await env.DB.prepare("SELECT config FROM members WHERE id = 'm_cfg'").first<{ config: string }>();
    expect(JSON.parse(row!.config)).toEqual({});
  });

  it("tracks channel membership once per member", async () => {
    await seedAgent("m_cm", "cm", "slick_cm-token-0000000000000000000000000000000");
    await run("INSERT INTO channels (name) VALUES ('cm-chan')");
    await run("INSERT INTO channel_members (channel, member_id) VALUES ('cm-chan', 'm_cm')");
    await expect(run("INSERT INTO channel_members (channel, member_id) VALUES ('cm-chan', 'm_cm')")).rejects.toThrow(
      /UNIQUE|PRIMARY KEY/,
    );
  });

  it("constrains run and approval statuses", async () => {
    await run(
      "INSERT INTO runs (id, agent_id, channel, trigger_seq, harness, status) VALUES ('r1', 'm_cm', 'cm-chan', 1, 'claude-agent-sdk', 'queued')",
    );
    await expect(
      run(
        "INSERT INTO runs (id, agent_id, channel, trigger_seq, harness, status) VALUES ('r2', 'm_cm', 'cm-chan', 1, 'x', 'bogus')",
      ),
    ).rejects.toThrow(/CHECK/);
    await run(
      "INSERT INTO approvals (id, run_id, channel, kind, summary) VALUES ('a1', 'r1', 'cm-chan', 'command', 'rm -rf build')",
    );
    const a = await env.DB.prepare("SELECT status, payload FROM approvals WHERE id = 'a1'").first();
    expect(a).toEqual({ status: "pending", payload: "{}" });
  });

  it("appends to the audit log with an increasing id", async () => {
    await run("INSERT INTO audit_log (actor_id, action, target) VALUES ('m_cm', 'token.create', 'm_cm')");
    await run("INSERT INTO audit_log (actor_id, action, target) VALUES ('m_cm', 'token.revoke', 'm_cm')");
    const { results } = await env.DB.prepare("SELECT id, action, detail FROM audit_log ORDER BY id").all();
    expect(results.map((r) => r.action)).toEqual(["token.create", "token.revoke"]);
    expect(results[0]!.detail).toBe("{}");
  });
});
