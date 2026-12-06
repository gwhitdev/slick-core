import type { TaskDto } from "@slick/shared";
import { type FormEvent, useEffect, useState } from "react";
import type { Api, MemberInfo } from "../lib/api.ts";

const ACTIVE = new Set(["open", "in_progress"]);

/** Side panel (APP-58): the channel's open and in-progress tasks. */
export function TasksPanel({
  api,
  channel,
  members,
  live,
  added = [],
  onOpenThread,
  onClose,
}: {
  api: Api;
  channel: string;
  members: Map<string, MemberInfo>;
  /** Tasks pushed over the socket; newer than what REST returned. */
  live: Record<string, TaskDto>;
  /** Tasks this view created, shown before the socket echoes them. */
  added?: TaskDto[];
  onOpenThread: (seq: number) => void;
  onClose: () => void;
}) {
  const [loaded, setLoaded] = useState<TaskDto[]>([]);
  const [mine, setMine] = useState<Record<string, TaskDto>>({});
  const [title, setTitle] = useState("");
  const [assignee, setAssignee] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.tasks(channel).then(setLoaded, () => setLoaded([]));
  }, [api, channel]);

  const byId = new Map<string, TaskDto>();
  for (const t of [...loaded, ...added, ...Object.values(mine), ...Object.values(live)]) {
    const seen = byId.get(t.id);
    if (!seen || t.updatedAt >= seen.updatedAt) byId.set(t.id, t);
  }
  const tasks = [...byId.values()]
    .filter((t) => t.channel === channel && ACTIVE.has(t.status))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const handle = (id: string | null) => (id ? `@${members.get(id)?.handle ?? id}` : null);
  const keep = (t: TaskDto) => setMine((m) => ({ ...m, [t.id]: t }));
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));

  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    try {
      keep(await api.createTask(channel, { title: title.trim(), ...(assignee ? { assignee } : {}) }));
      setTitle("");
      setError(null);
    } catch (err) {
      fail(err);
    }
  };

  return (
    <aside
      className="fixed inset-0 z-30 flex flex-col bg-white md:static md:z-auto md:w-96 md:shrink-0 md:border-l md:border-slate-200 dark:bg-slate-950 md:dark:border-slate-800"
      aria-label="Tasks"
    >
      <header className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-800">
        <h2 className="font-semibold">Tasks</h2>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close tasks"
          className="text-slate-400 hover:text-slate-700"
        >
          ✕
        </button>
      </header>
      <form onSubmit={add} className="flex gap-2 border-b border-slate-200 p-3 dark:border-slate-800">
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Add a task…"
          aria-label="New task"
          maxLength={200}
          className="min-w-0 flex-1 rounded border border-slate-300 bg-transparent px-2 py-1 text-sm outline-none focus:border-sky-500 dark:border-slate-700"
        />
        <select
          value={assignee}
          onChange={(e) => setAssignee(e.target.value)}
          aria-label="Assign to"
          className="rounded border border-slate-300 bg-transparent px-1 text-sm dark:border-slate-700"
        >
          <option value="">Nobody</option>
          {[...members.values()].map((m) => (
            <option key={m.id} value={m.handle}>
              @{m.handle}
            </option>
          ))}
        </select>
      </form>
      {error && (
        <p role="alert" className="px-4 pt-2 text-xs text-red-600">
          {error}
        </p>
      )}
      <ul className="flex-1 overflow-y-auto">
        {tasks.length === 0 && <li className="p-4 text-sm text-slate-500">Nothing to do.</li>}
        {tasks.map((t) => (
          <li
            key={t.id}
            className="flex items-start gap-2 border-b border-slate-100 px-4 py-2 text-sm dark:border-slate-800"
          >
            <input
              type="checkbox"
              aria-label={`Done: ${t.title}`}
              className="mt-1"
              onChange={() => api.updateTask(t.id, { status: "done" }).then(keep, fail)}
            />
            <div className="min-w-0 flex-1">
              <div className="break-words">{t.title}</div>
              <div className="flex flex-wrap gap-2 text-xs text-slate-500">
                {handle(t.assigneeId) && <span>{handle(t.assigneeId)}</span>}
                {t.status === "in_progress" ? (
                  <span className="text-violet-600">in progress</span>
                ) : (
                  <button
                    type="button"
                    onClick={() => api.updateTask(t.id, { status: "in_progress" }).then(keep, fail)}
                    className="hover:underline"
                  >
                    Start
                  </button>
                )}
                {t.sourceSeq !== null && (
                  <button
                    type="button"
                    onClick={() => onOpenThread(t.sourceSeq!)}
                    className="text-sky-600 hover:underline"
                  >
                    From message {t.sourceSeq}
                  </button>
                )}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </aside>
  );
}
