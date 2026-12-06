import { env } from "cloudflare:workers";
import { AgentToken } from "../src/domain/member/AgentToken";

/** Creates (or replaces) an agent member with one active token. */
export async function seedAgent(id: string, handle: string, token: string, agentType = "claude-code") {
  const hash = await AgentToken.parse(token).hash();
  await env.DB.batch([
    env.DB.prepare("INSERT OR REPLACE INTO members (id, handle, kind, agent_type) VALUES (?, ?, 'agent', ?)").bind(
      id,
      handle,
      agentType,
    ),
    env.DB.prepare("INSERT OR REPLACE INTO tokens (id, member_id, token_hash) VALUES (?, ?, ?)").bind(
      `t_${id}`,
      id,
      hash,
    ),
  ]);
}

/** Registers channels in D1 (the MCP tools and REST API only serve known channels). */
export async function seedChannels(...names: string[]) {
  await env.DB.batch(names.map((n) => env.DB.prepare("INSERT OR IGNORE INTO channels (name) VALUES (?)").bind(n)));
}

/** Joins a member to channels. */
export async function seedMembership(memberId: string, ...channels: string[]) {
  await seedChannels(...channels);
  await env.DB.batch(
    channels.map((c) =>
      env.DB.prepare("INSERT OR IGNORE INTO channel_members (channel, member_id) VALUES (?, ?)").bind(c, memberId),
    ),
  );
}
