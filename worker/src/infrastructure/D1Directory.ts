import type { AgentStore, TokenSummary } from "../application/AgentAdmin";
import type { ChannelDirectoryStore, ChannelMemberSummary, ChannelSummary } from "../application/ChannelDirectory";

const isUniqueViolation = (err: unknown) => err instanceof Error && /UNIQUE|PRIMARY KEY/i.test(err.message);

/** Adapter: channels, channel_members, members and tokens in D1. */
export class D1Directory implements ChannelDirectoryStore, AgentStore {
  constructor(private readonly db: D1Database) {}

  async exists(name: string): Promise<boolean> {
    return (
      (await this.db.prepare("SELECT 1 FROM channels WHERE name = ? AND archived_at IS NULL").bind(name).first()) !==
      null
    );
  }

  async list(memberId: string): Promise<ChannelSummary[]> {
    const { results } = await this.db
      .prepare(
        `SELECT c.name, c.topic, c.created_at, cm.member_id IS NOT NULL AS joined
         FROM channels c LEFT JOIN channel_members cm ON cm.channel = c.name AND cm.member_id = ?
         WHERE c.archived_at IS NULL ORDER BY c.name`,
      )
      .bind(memberId)
      .all<{ name: string; topic: string; created_at: string; joined: number }>();
    return results.map((r) => ({ name: r.name, topic: r.topic, createdAt: r.created_at, joined: r.joined === 1 }));
  }

  async create(name: string, topic: string, creatorId: string): Promise<boolean> {
    try {
      await this.db.batch([
        this.db.prepare("INSERT INTO channels (name, topic, created_by) VALUES (?, ?, ?)").bind(name, topic, creatorId),
        this.db.prepare("INSERT INTO channel_members (channel, member_id) VALUES (?, ?)").bind(name, creatorId),
      ]);
      return true;
    } catch (err) {
      if (isUniqueViolation(err)) return false;
      throw err;
    }
  }

  async join(name: string, memberId: string): Promise<void> {
    await this.db
      .prepare("INSERT OR IGNORE INTO channel_members (channel, member_id) VALUES (?, ?)")
      .bind(name, memberId)
      .run();
  }

  async members(name: string): Promise<ChannelMemberSummary[]> {
    const { results } = await this.db
      .prepare(
        `SELECT m.id, m.handle, m.kind FROM channel_members cm JOIN members m ON m.id = cm.member_id
         WHERE cm.channel = ? ORDER BY m.handle`,
      )
      .bind(name)
      .all<ChannelMemberSummary>();
    return results;
  }

  async allMembers(): Promise<ChannelMemberSummary[]> {
    const { results } = await this.db
      .prepare("SELECT id, handle, kind, agent_type AS agentType FROM members ORDER BY handle")
      .all<ChannelMemberSummary>();
    return results;
  }

  async createAgent(agent: { id: string; handle: string; agentType: string }): Promise<boolean> {
    try {
      await this.db
        .prepare("INSERT INTO members (id, handle, kind, agent_type) VALUES (?, ?, 'agent', ?)")
        .bind(agent.id, agent.handle, agent.agentType)
        .run();
      return true;
    } catch (err) {
      if (isUniqueViolation(err)) return false;
      throw err;
    }
  }

  async isAgent(memberId: string): Promise<boolean> {
    return (
      (await this.db.prepare("SELECT 1 FROM members WHERE id = ? AND kind = 'agent'").bind(memberId).first()) !== null
    );
  }

  async addToken(token: { id: string; memberId: string; hash: string; label: string }): Promise<void> {
    await this.db
      .prepare("INSERT INTO tokens (id, member_id, token_hash, label) VALUES (?, ?, ?, ?)")
      .bind(token.id, token.memberId, token.hash, token.label)
      .run();
  }

  async listTokens(memberId: string): Promise<TokenSummary[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id, label, created_at AS createdAt, revoked_at AS revokedAt FROM tokens
         WHERE member_id = ? ORDER BY created_at`,
      )
      .bind(memberId)
      .all<TokenSummary>();
    return results;
  }

  async revokeToken(tokenId: string): Promise<string | null> {
    const row = await this.db
      .prepare(
        `UPDATE tokens SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ? AND revoked_at IS NULL RETURNING member_id`,
      )
      .bind(tokenId)
      .first<{ member_id: string }>();
    return row?.member_id ?? null;
  }
}
