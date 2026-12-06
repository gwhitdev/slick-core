import type { MessageDto, TaskDto } from "@slick/shared";
import { useEffect, useRef, useState } from "react";
import type { Api, ChannelInfo, MemberInfo } from "../lib/api.ts";
import { lastSeqOf, pendingApprovals, topLevel, typingIn } from "../lib/channelState.ts";
import { type OpenSocket, useChannel } from "../lib/useChannel.ts";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { Composer } from "./Composer.tsx";
import { MenuButton } from "./MenuButton.tsx";
import { MessageView } from "./MessageView.tsx";
import { RunsPanel } from "./RunsPanel.tsx";
import { TasksPanel } from "./TasksPanel.tsx";
import { ThreadPanel } from "./ThreadPanel.tsx";

export function ChannelView({
  api,
  channel,
  members,
  openSocket,
  initialThread = null,
  menu,
}: {
  /** The small-screen channel drawer toggle. */
  menu?: { open: boolean; onToggle: () => void };
  api: Api;
  channel: ChannelInfo;
  members: Map<string, MemberInfo>;
  openSocket?: OpenSocket;
  /** Open this thread on mount (e.g. from a search result). */
  initialThread?: number | null;
}) {
  const { state, send } = useChannel(api, channel.name, openSocket);
  const [thread, setThreadState] = useState<number | null>(initialThread);
  /** The side panel shown when no thread is open. */
  const [side, setSide] = useState<"runs" | "tasks" | null>(null);
  const [addedTasks, setAddedTasks] = useState<TaskDto[]>([]);
  const setThread = (seq: number | null) => {
    setThreadState(seq);
    if (seq !== null) setSide(null);
  };
  const toggleSide = (panel: "runs" | "tasks") => {
    setSide(side === panel ? null : panel);
    setThreadState(null);
  };
  const makeTask = (m: MessageDto) => {
    const title =
      m.body
        .split("\n")
        .find((l) => l.trim())
        ?.trim()
        .slice(0, 200) ?? `Message ${m.seq}`;
    api.createTask(channel.name, { title, sourceSeq: m.seq }).then(
      (task) => setAddedTasks((t) => [...t, task]),
      () => {},
    );
    setThreadState(null);
    setSide("tasks");
  };
  const bottom = useRef<HTMLDivElement>(null);
  const roots = topLevel(state.messages);
  const lastSeq = lastSeqOf(state);
  const handles = [...members.values()].map((m) => m.handle);
  const runs = Object.values(state.runs).filter((r) => r.status === "running" || r.status === "waiting_approval");
  const pending = pendingApprovals(state);
  const react = (seq: number, emoji: string, on: boolean) => send({ type: "react", seq, emoji, on });
  const decide = (id: string, allow: boolean, message?: string) =>
    send(message ? { type: "approval.decide", id, allow, message } : { type: "approval.decide", id, allow });

  useEffect(() => {
    bottom.current?.scrollIntoView?.({ block: "end" });
    if (lastSeq > 0 && document.visibilityState === "visible") send({ type: "read", seq: lastSeq });
  }, [lastSeq, send]);

  return (
    <div className="flex min-w-0 flex-1">
      <section className="flex min-w-0 flex-1 flex-col" aria-label={`#${channel.name}`}>
        <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          {menu && <MenuButton {...menu} />}
          <h1 className="whitespace-nowrap font-semibold"># {channel.name}</h1>
          {channel.topic && (
            <span className="hidden min-w-0 truncate text-sm text-slate-500 sm:inline">{channel.topic}</span>
          )}
          <span className="ml-auto flex shrink-0 items-center gap-3 whitespace-nowrap text-xs text-slate-500">
            <button
              type="button"
              aria-label="Tasks"
              aria-pressed={side === "tasks"}
              onClick={() => toggleSide("tasks")}
              className="rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-800"
            >
              ✅<span className="hidden sm:inline"> Tasks</span>
            </button>
            <button
              type="button"
              aria-label="Agents and runs"
              aria-pressed={side === "runs"}
              onClick={() => toggleSide("runs")}
              className="rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-800"
            >
              🤖<span className="hidden sm:inline"> Agents &amp; runs</span>
            </button>
            <span title={state.presence.map((p) => `@${p.handle}`).join(", ")}>{state.presence.length} here</span>
            <button
              type="button"
              aria-label={state.paused ? "Resume agents" : "Pause all agents"}
              onClick={() => api.setPaused(!state.paused).catch(() => {})}
              className={`rounded px-2 py-0.5 font-medium ${
                state.paused
                  ? "bg-emerald-600 text-white hover:bg-emerald-700"
                  : "border border-red-300 text-red-700 hover:bg-red-50 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-950"
              }`}
            >
              {state.paused ? "▶ Resume" : "🛑"}
              <span className="hidden sm:inline">{state.paused ? " agents" : " Pause all agents"}</span>
            </button>
            <span
              data-testid="connection"
              className={state.connection === "live" ? "text-emerald-600" : "text-amber-600"}
            >
              {state.connection}
            </span>
          </span>
        </header>
        {state.paused && (
          <div className="border-b border-red-200 bg-red-50 px-4 py-1 text-xs text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
            Agents are paused: runners have stopped their work and won't start more until you resume.
          </div>
        )}
        {runs.length > 0 && (
          <div className="border-b border-slate-200 bg-violet-50 px-4 py-1 text-xs text-violet-800 dark:border-slate-800 dark:bg-violet-950 dark:text-violet-200">
            {runs.map((r) => (
              <span key={r.id} className="mr-3">
                @{members.get(r.agentId)?.handle ?? r.agentId}{" "}
                {r.status === "running" ? "is working…" : "needs approval"}
              </span>
            ))}
          </div>
        )}
        {pending.length > 0 && (
          <div className="max-h-[40%] overflow-y-auto border-b border-slate-200 dark:border-slate-800">
            {pending.map((a) => (
              <ApprovalCard
                key={a.id}
                approval={a}
                agent={members.get(a.agentId)}
                onDecide={decide}
                onOpenThread={setThread}
              />
            ))}
          </div>
        )}
        <div className="flex-1 overflow-y-auto py-2">
          {roots.length === 0 && <p className="px-4 py-8 text-center text-sm text-slate-400">No messages yet.</p>}
          {roots.map((m) => (
            <MessageView
              key={m.seq}
              message={m}
              author={members.get(m.authorId)}
              onOpenThread={setThread}
              me={state.me}
              members={members}
              onReact={react}
              onMakeTask={makeTask}
            />
          ))}
          <div ref={bottom} />
        </div>
        {state.error && <p className="px-4 text-xs text-red-600">{state.error}</p>}
        <Composer
          handles={handles}
          placeholder={`Message #${channel.name}`}
          onSend={async (body) => {
            await api.post(channel.name, body);
          }}
          onTyping={() => send({ type: "typing", threadRootSeq: null })}
          typing={typingIn(state, null)}
        />
      </section>
      {side === "tasks" && thread === null && (
        <TasksPanel
          api={api}
          channel={channel.name}
          members={members}
          live={state.tasks}
          added={addedTasks}
          onOpenThread={setThread}
          onClose={() => setSide(null)}
        />
      )}
      {side === "runs" && thread === null && (
        <RunsPanel
          api={api}
          channel={channel.name}
          members={members}
          presence={state.presence}
          launchers={state.launchers}
          live={state.runs}
          onStop={(runId) => send({ type: "run.cancel", runId })}
          onOpenThread={setThread}
          onClose={() => setSide(null)}
        />
      )}
      {thread !== null && (
        <ThreadPanel
          api={api}
          channel={channel.name}
          rootSeq={thread}
          live={state.messages}
          members={members}
          approvals={Object.values(state.approvals).filter((a) => a.threadRootSeq === thread)}
          onDecide={decide}
          onClose={() => setThread(null)}
          me={state.me}
          onReact={react}
          onTyping={() => send({ type: "typing", threadRootSeq: thread })}
          typing={typingIn(state, thread)}
        />
      )}
    </div>
  );
}
