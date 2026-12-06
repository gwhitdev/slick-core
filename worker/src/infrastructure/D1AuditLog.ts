import type { AuditEntry, AuditLog } from "../application/ports";

/** Adapter: append-only audit_log table in D1. */
export class D1AuditLog implements AuditLog {
  constructor(private readonly db: D1Database) {}

  async record(entry: AuditEntry): Promise<void> {
    await this.db
      .prepare("INSERT INTO audit_log (actor_id, action, target, detail) VALUES (?, ?, ?, ?)")
      .bind(entry.actorId, entry.action, entry.target ?? null, JSON.stringify(entry.detail ?? {}))
      .run();
  }
}
