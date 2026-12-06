import { FINAL_RUN_STATUSES, type RunEvent, type RunReport, type RunStatus } from "@slick/shared";

/** A run as listed in the runs panel. */
export interface RunRow extends RunEvent {
  sessionId: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

interface Row {
  id: string;
  agent_id: string;
  channel: string;
  trigger_seq: number;
  thread_root_seq: number | null;
  harness: string;
  status: RunStatus;
  session_id: string | null;
  cost_usd: number | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
}

const ACTIVE = "('queued', 'running', 'waiting_approval')";

function toRow(r: Row): RunRow {
  return {
    id: r.id,
    agentId: r.agent_id,
    status: r.status,
    triggerSeq: r.trigger_seq,
    threadRootSeq: r.thread_root_seq,
    harness: r.harness,
    costUsd: r.cost_usd,
    error: r.error,
    sessionId: r.session_id,
    createdAt: r.created_at,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    updatedAt: r.ended_at ?? r.started_at ?? r.created_at,
  };
}

/**
 * Agent runs in D1. A runner may only touch its own runs in the channel it
 * reported them in, and a finished run never changes again.
 */
export class D1RunLog {
  constructor(private readonly db: D1Database) {}

  /** Stores the report and returns the event to broadcast, or null if it was refused. */
  async record(channel: string, agentId: string, run: RunReport, at: Date): Promise<RunEvent | null> {
    const now = at.toISOString();
    const final = FINAL_RUN_STATUSES.includes(run.status) ? 1 : 0;
    const running = run.status === "running" ? 1 : 0;
    const result = await this.db
      .prepare(
        `INSERT INTO runs (id, agent_id, channel, trigger_seq, thread_root_seq, harness, status,
                           session_id, cost_usd, error, created_at, started_at, ended_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11,
                 CASE WHEN ?12 = 1 OR ?13 = 1 THEN ?11 END, CASE WHEN ?13 = 1 THEN ?11 END)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           session_id = COALESCE(excluded.session_id, runs.session_id),
           cost_usd = COALESCE(excluded.cost_usd, runs.cost_usd),
           error = COALESCE(excluded.error, runs.error),
           started_at = COALESCE(runs.started_at, excluded.started_at),
           ended_at = COALESCE(runs.ended_at, excluded.ended_at)
         WHERE runs.agent_id = excluded.agent_id
           AND runs.channel = excluded.channel
           AND runs.status NOT IN ('succeeded', 'failed', 'cancelled')`,
      )
      .bind(
        run.id,
        agentId,
        channel,
        run.triggerSeq,
        run.threadRootSeq,
        run.harness,
        run.status,
        run.sessionId ?? null,
        run.costUsd ?? null,
        run.error ?? null,
        now,
        running,
        final,
      )
      .run();
    if (result.meta.changes === 0) return null;
    const event: RunEvent = {
      id: run.id,
      agentId,
      status: run.status,
      triggerSeq: run.triggerSeq,
      threadRootSeq: run.threadRootSeq,
      updatedAt: now,
      harness: run.harness,
    };
    if (run.costUsd !== undefined) event.costUsd = run.costUsd;
    if (run.error !== undefined) event.error = run.error;
    if (run.detail !== undefined) event.detail = run.detail;
    return event;
  }

  /** The channel's most recent runs, newest first. */
  async list(channel: string, limit = 50): Promise<RunRow[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM runs WHERE channel = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .bind(channel, Math.min(Math.max(1, limit), 200))
      .all<Row>();
    return results.map(toRow);
  }

  async active(channel: string): Promise<RunRow[]> {
    const { results } = await this.db
      .prepare(`SELECT * FROM runs WHERE channel = ? AND status IN ${ACTIVE} ORDER BY created_at`)
      .bind(channel)
      .all<Row>();
    return results.map(toRow);
  }

  async get(id: string): Promise<RunRow | null> {
    const row = await this.db.prepare("SELECT * FROM runs WHERE id = ?").bind(id).first<Row>();
    return row ? toRow(row) : null;
  }

  /**
   * Marks the agent's active runs in the channel that its runner no longer holds
   * as failed, and withdraws their pending approvals. Returns what changed.
   */
  async reconcile(channel: string, agentId: string, keep: string[], at: Date) {
    const lost = (
      await this.db
        .prepare(`SELECT id FROM runs WHERE channel = ? AND agent_id = ? AND status IN ${ACTIVE}`)
        .bind(channel, agentId)
        .all<{ id: string }>()
    ).results
      .map((r) => r.id)
      .filter((id) => !keep.includes(id));
    if (lost.length === 0) return { runs: [] as RunRow[], approvalIds: [] as string[] };
    const now = at.toISOString();
    const marks = lost.map(() => "?").join(",");
    const approvals = (
      await this.db
        .prepare(`SELECT id FROM approvals WHERE status = 'pending' AND run_id IN (${marks})`)
        .bind(...lost)
        .all<{ id: string }>()
    ).results.map((r) => r.id);
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE runs SET status = 'failed', error = 'Lost: the runner restarted before this run finished', ended_at = ?
           WHERE id IN (${marks}) AND status IN ${ACTIVE}`,
        )
        .bind(now, ...lost),
      this.db
        .prepare(
          `UPDATE approvals SET status = 'expired', decided_at = ? WHERE status = 'pending' AND run_id IN (${marks})`,
        )
        .bind(now, ...lost),
      this.db
        .prepare("INSERT INTO audit_log (actor_id, action, target, detail) VALUES (?, 'runs.reconcile', ?, ?)")
        .bind(agentId, channel, JSON.stringify({ failed: lost })),
    ]);
    const runs = (await Promise.all(lost.map((id) => this.get(id)))).filter((r): r is RunRow => r !== null);
    return { runs, approvalIds: approvals };
  }
}
