import type { ApprovalDto, ApprovalRequestDto } from "@slick/shared";

interface Row {
  id: string;
  run_id: string;
  channel: string;
  kind: string;
  summary: string;
  payload: string;
  status: ApprovalDto["status"];
  requested_at: string;
  decided_by: string | null;
  decided_at: string | null;
  note: string | null;
  agent_id: string;
  thread_root_seq: number | null;
}

const SELECT = `SELECT a.*, r.agent_id, r.thread_root_seq FROM approvals a JOIN runs r ON r.id = a.run_id`;

/**
 * Approval cards in D1 (APP-51). An agent may only ask about its own unfinished
 * run in this channel; a decision only lands on a pending card; every step is
 * audited.
 */
export class D1ApprovalLog {
  constructor(private readonly db: D1Database) {}

  async request(channel: string, agentId: string, a: ApprovalRequestDto, at: Date): Promise<ApprovalDto | string> {
    const run = await this.db
      .prepare("SELECT agent_id, channel, status FROM runs WHERE id = ?")
      .bind(a.runId)
      .first<{ agent_id: string; channel: string; status: string }>();
    if (!run || run.agent_id !== agentId || run.channel !== channel)
      return `Run ${a.runId} is not yours in #${channel}`;
    if (["succeeded", "failed", "cancelled"].includes(run.status)) return `Run ${a.runId} is finished`;
    const now = at.toISOString();
    try {
      await this.db.batch([
        this.db
          .prepare(
            "INSERT INTO approvals (id, run_id, channel, kind, summary, payload, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .bind(a.id, a.runId, channel, a.tool, a.summary, a.input, now),
        this.audit(agentId, "approval.request", a.id, { run: a.runId, tool: a.tool, summary: a.summary }),
      ]);
    } catch {
      return `Approval ${a.id} already exists`;
    }
    return (await this.get(a.id))!;
  }

  async decide(channel: string, humanId: string, id: string, allow: boolean, note: string | null, at: Date) {
    const status = allow ? "approved" : "denied";
    const [update] = await this.db.batch([
      this.db
        .prepare(
          "UPDATE approvals SET status = ?, decided_by = ?, decided_at = ?, note = ? WHERE id = ? AND channel = ? AND status = 'pending'",
        )
        .bind(status, humanId, at.toISOString(), note, id, channel),
      this.db
        .prepare(
          "INSERT INTO audit_log (actor_id, action, target, detail) SELECT ?, 'approval.decide', ?, ? WHERE changes() > 0",
        )
        .bind(humanId, id, JSON.stringify({ status, note })),
    ]);
    if (!update || update.meta.changes === 0) return null;
    return this.get(id);
  }

  async expire(channel: string, agentId: string, id: string, at: Date) {
    const [update] = await this.db.batch([
      this.db
        .prepare(
          `UPDATE approvals SET status = 'expired', decided_at = ? WHERE id = ? AND channel = ? AND status = 'pending'
             AND run_id IN (SELECT id FROM runs WHERE agent_id = ?)`,
        )
        .bind(at.toISOString(), id, channel, agentId),
      this.db
        .prepare(
          "INSERT INTO audit_log (actor_id, action, target, detail) SELECT ?, 'approval.expire', ?, '{}' WHERE changes() > 0",
        )
        .bind(agentId, id),
    ]);
    if (!update || update.meta.changes === 0) return null;
    return this.get(id);
  }

  async get(id: string): Promise<ApprovalDto | null> {
    const row = await this.db.prepare(`${SELECT} WHERE a.id = ?`).bind(id).first<Row>();
    return row ? toDto(row) : null;
  }

  /** Pending approvals plus the most recently requested others, oldest first. */
  async recent(channel: string, limit = 50): Promise<ApprovalDto[]> {
    const { results } = await this.db
      .prepare(
        `SELECT * FROM (${SELECT} WHERE a.channel = ?1 AND (a.status = 'pending' OR a.id IN
           (SELECT id FROM approvals WHERE channel = ?1 ORDER BY requested_at DESC LIMIT ?2)))
         ORDER BY requested_at`,
      )
      .bind(channel, limit)
      .all<Row>();
    return results.map(toDto);
  }

  private audit(actorId: string, action: string, target: string, detail: Record<string, unknown>) {
    return this.db
      .prepare("INSERT INTO audit_log (actor_id, action, target, detail) VALUES (?, ?, ?, ?)")
      .bind(actorId, action, target, JSON.stringify(detail));
  }
}

function toDto(r: Row): ApprovalDto {
  return {
    id: r.id,
    runId: r.run_id,
    agentId: r.agent_id,
    channel: r.channel,
    threadRootSeq: r.thread_root_seq,
    tool: r.kind,
    summary: r.summary,
    input: r.payload,
    status: r.status,
    requestedAt: r.requested_at,
    decidedBy: r.decided_by,
    decidedAt: r.decided_at,
    note: r.note,
  };
}
