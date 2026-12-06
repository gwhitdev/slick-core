import type { TaskDto, TaskStatus } from "@slick/shared";
import type { TaskStore } from "../application/TaskService";

type Row = {
  id: string;
  channel: string;
  title: string;
  status: TaskStatus;
  assignee_id: string | null;
  created_by: string;
  source_seq: number | null;
  created_at: string;
  updated_at: string;
};

const toTask = (r: Row): TaskDto => ({
  id: r.id,
  channel: r.channel,
  title: r.title,
  status: r.status,
  assigneeId: r.assignee_id,
  createdBy: r.created_by,
  sourceSeq: r.source_seq,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** Adapter: tasks in D1 (APP-58). */
export class D1Tasks implements TaskStore {
  constructor(private readonly db: D1Database) {}

  async insert(t: TaskDto): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO tasks (id, channel, title, status, assignee_id, created_by, source_seq, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(t.id, t.channel, t.title, t.status, t.assigneeId, t.createdBy, t.sourceSeq, t.createdAt, t.updatedAt)
      .run();
  }

  async get(id: string): Promise<TaskDto | null> {
    const row = await this.db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first<Row>();
    return row ? toTask(row) : null;
  }

  async update(t: TaskDto): Promise<void> {
    await this.db
      .prepare("UPDATE tasks SET title = ?, status = ?, assignee_id = ?, updated_at = ? WHERE id = ?")
      .bind(t.title, t.status, t.assigneeId, t.updatedAt, t.id)
      .run();
  }

  async list(q: { channel?: string; statuses: readonly TaskStatus[]; assigneeId?: string; limit: number }) {
    const where = [`status IN (${q.statuses.map(() => "?").join(",")})`];
    const args: unknown[] = [...q.statuses];
    if (q.channel) {
      where.push("channel = ?");
      args.push(q.channel);
    }
    if (q.assigneeId) {
      where.push("assignee_id = ?");
      args.push(q.assigneeId);
    }
    const { results } = await this.db
      .prepare(`SELECT * FROM tasks WHERE ${where.join(" AND ")} ORDER BY created_at, id LIMIT ?`)
      .bind(...args, q.limit)
      .all<Row>();
    return results.map(toTask);
  }

  async memberIdByHandle(handle: string): Promise<string | null> {
    const row = await this.db.prepare("SELECT id FROM members WHERE handle = ?").bind(handle).first<{ id: string }>();
    return row?.id ?? null;
  }
}
