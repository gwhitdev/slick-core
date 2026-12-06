import type { ControlFrame } from "@slick/shared";

const PAUSED = "agents.paused";

/** The global agent pause, kept in D1 `settings` (APP-52). */
export class D1Control {
  constructor(private readonly db: D1Database) {}

  async get(): Promise<ControlFrame> {
    const row = await this.db
      .prepare("SELECT value, updated_at, updated_by FROM settings WHERE key = ?")
      .bind(PAUSED)
      .first<{ value: string; updated_at: string; updated_by: string | null }>();
    return { type: "control", paused: row?.value === "true", by: row?.updated_by ?? null, at: row?.updated_at ?? null };
  }

  async setPaused(paused: boolean, by: string, at: Date): Promise<ControlFrame> {
    const now = at.toISOString();
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        )
        .bind(PAUSED, String(paused), now, by),
      this.db
        .prepare("INSERT INTO audit_log (actor_id, action, target, detail) VALUES (?, ?, 'agents', '{}')")
        .bind(by, paused ? "control.pause" : "control.resume"),
    ]);
    return { type: "control", paused, by, at: now };
  }
}
