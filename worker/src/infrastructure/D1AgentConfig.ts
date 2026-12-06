import { type AgentConfig, parseAgentConfig } from "@slick/shared";

/** Per-agent settings in members.config (APP-53). */
export class D1AgentConfig {
  constructor(private readonly db: D1Database) {}

  /** The agent's config, or null if there is no such agent. */
  async get(agentId: string): Promise<AgentConfig | null> {
    const row = await this.db
      .prepare("SELECT config FROM members WHERE id = ? AND kind = 'agent'")
      .bind(agentId)
      .first<{ config: string }>();
    if (!row) return null;
    try {
      const parsed = parseAgentConfig(JSON.parse(row.config));
      return typeof parsed === "string" ? {} : parsed;
    } catch {
      return {};
    }
  }

  /** Replaces the agent's config; false if there is no such agent. */
  async set(agentId: string, config: AgentConfig, actorId: string): Promise<boolean> {
    const [update] = await this.db.batch([
      this.db
        .prepare("UPDATE members SET config = ? WHERE id = ? AND kind = 'agent'")
        .bind(JSON.stringify(config), agentId),
      this.db
        .prepare(
          "INSERT INTO audit_log (actor_id, action, target, detail) SELECT ?, 'agent.config', ?, ? WHERE changes() > 0",
        )
        .bind(actorId, agentId, JSON.stringify(config)),
    ]);
    return (update?.meta.changes ?? 0) > 0;
  }
}
