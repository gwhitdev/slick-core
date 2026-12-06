import { TASK_STATUSES, type TaskDto, type TaskStatus } from "@slick/shared";
import { DomainError } from "../domain/DomainError";
import { TaskTitle } from "../domain/task/TaskTitle";
import { NotFoundError } from "./ChannelDirectory";
import type { AuditLog, Clock } from "./ports";

/** Port: tasks and the member lookups they need (D1). */
export interface TaskStore {
  insert(task: TaskDto): Promise<void>;
  get(id: string): Promise<TaskDto | null>;
  update(task: TaskDto): Promise<void>;
  list(query: {
    channel?: string;
    statuses: readonly TaskStatus[];
    assigneeId?: string;
    limit: number;
  }): Promise<TaskDto[]>;
  memberIdByHandle(handle: string): Promise<string | null>;
}

export interface CreateTaskCommand {
  channel: string;
  title: unknown;
  actorId: string;
  /** A handle (with or without @), or null/undefined for nobody. */
  assignee?: unknown;
  sourceSeq?: unknown;
  /** The channel's last seq, to check sourceSeq points at a real message. */
  lastSeq: number;
}

export interface UpdateTaskCommand {
  id: string;
  actorId: string;
  title?: unknown;
  status?: unknown;
  /** A handle, or null to unassign; undefined leaves it alone. */
  assignee?: unknown;
}

/** Statuses a list shows by default: work still to do. */
export const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = ["open", "in_progress"];
export const MAX_TASKS = 100;

/** Use cases for tasks (APP-58). */
export class TaskService {
  constructor(
    private readonly store: TaskStore,
    private readonly audit: AuditLog,
    private readonly clock: Clock,
  ) {}

  async create(cmd: CreateTaskCommand): Promise<TaskDto> {
    const title = TaskTitle.create(cmd.title).value;
    const sourceSeq = cmd.sourceSeq === undefined || cmd.sourceSeq === null ? null : cmd.sourceSeq;
    if (
      sourceSeq !== null &&
      !(Number.isInteger(sourceSeq) && (sourceSeq as number) >= 1 && (sourceSeq as number) <= cmd.lastSeq)
    ) {
      throw new DomainError(`No message ${String(sourceSeq)} in #${cmd.channel}`);
    }
    const now = this.clock.now().toISOString();
    const task: TaskDto = {
      id: `task_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`,
      channel: cmd.channel,
      title,
      status: "open",
      assigneeId: await this.assigneeId(cmd.assignee ?? null),
      createdBy: cmd.actorId,
      sourceSeq: sourceSeq as number | null,
      createdAt: now,
      updatedAt: now,
    };
    await this.store.insert(task);
    await this.audit.record({
      actorId: cmd.actorId,
      action: "task.create",
      target: task.id,
      detail: { channel: task.channel },
    });
    return task;
  }

  async update(cmd: UpdateTaskCommand): Promise<TaskDto> {
    const task = await this.store.get(cmd.id);
    if (!task) throw new NotFoundError(`No task ${cmd.id}`);
    const next: TaskDto = { ...task };
    if (cmd.title !== undefined) next.title = TaskTitle.create(cmd.title).value;
    if (cmd.status !== undefined) next.status = parseStatus(cmd.status);
    if (cmd.assignee !== undefined) next.assigneeId = await this.assigneeId(cmd.assignee);
    next.updatedAt = this.clock.now().toISOString();
    await this.store.update(next);
    const changed = (["title", "status", "assigneeId"] as const).filter((k) => next[k] !== task[k]);
    await this.audit.record({
      actorId: cmd.actorId,
      action: "task.update",
      target: task.id,
      detail: Object.fromEntries(changed.map((k) => [k, next[k]])),
    });
    return next;
  }

  /** `status` is one status, "all", or omitted for open and in-progress tasks. */
  async list(query: { channel?: string; status?: unknown; assigneeId?: string }): Promise<TaskDto[]> {
    const statuses =
      query.status === undefined || query.status === null || query.status === ""
        ? ACTIVE_TASK_STATUSES
        : query.status === "all"
          ? TASK_STATUSES
          : [parseStatus(query.status)];
    return this.store.list({ channel: query.channel, statuses, assigneeId: query.assigneeId, limit: MAX_TASKS });
  }

  private async assigneeId(raw: unknown): Promise<string | null> {
    if (raw === null || raw === "") return null;
    if (typeof raw !== "string") throw new DomainError("assignee must be a handle or null");
    const handle = raw.replace(/^@/, "").toLowerCase();
    const id = await this.store.memberIdByHandle(handle);
    if (!id) throw new DomainError(`No member @${handle}`);
    return id;
  }
}

function parseStatus(raw: unknown): TaskStatus {
  if (!TASK_STATUSES.includes(raw as TaskStatus)) {
    throw new DomainError(`status must be one of ${TASK_STATUSES.join(", ")}`);
  }
  return raw as TaskStatus;
}
