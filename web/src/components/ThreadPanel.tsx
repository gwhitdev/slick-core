import type { ApprovalDto, MessageDto } from "@slick/shared";
import { useEffect, useState } from "react";
import type { Api, MemberInfo } from "../lib/api.ts";
import { threadOf } from "../lib/channelState.ts";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { Composer } from "./Composer.tsx";
import { MessageView } from "./MessageView.tsx";

/** Side panel for one thread: loads it over REST, then follows live messages. */
export function ThreadPanel({
  api,
  channel,
  rootSeq,
  live,
  members,
  approvals = [],
  onDecide = () => {},
  onClose,
  me = null,
  onReact,
  onTyping,
  typing,
}: {
  api: Api;
  channel: string;
  rootSeq: number;
  live: MessageDto[];
  members: Map<string, MemberInfo>;
  approvals?: ApprovalDto[];
  onDecide?: (id: string, allow: boolean, message?: string) => void;
  onClose: () => void;
  me?: string | null;
  onReact?: (seq: number, emoji: string, on: boolean) => void;
  onTyping?: () => void;
  typing?: string[];
}) {
  const [loaded, setLoaded] = useState<MessageDto[]>([]);
  useEffect(() => {
    setLoaded([]);
    api.thread(channel, rootSeq).then(setLoaded, () => setLoaded([]));
  }, [api, channel, rootSeq]);

  const bySeq = new Map([...loaded, ...threadOf(live, rootSeq)].map((m) => [m.seq, m]));
  const messages = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const handles = [...members.values()].map((m) => m.handle);

  return (
    <aside
      className="fixed inset-0 z-30 flex flex-col bg-white md:static md:z-auto md:w-96 md:shrink-0 md:border-l md:border-slate-200 dark:bg-slate-950 md:dark:border-slate-800"
      aria-label="Thread"
    >
      <header className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-800">
        <h2 className="font-semibold">Thread</h2>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close thread"
          className="text-slate-400 hover:text-slate-700"
        >
          ✕
        </button>
      </header>
      <div className="flex-1 overflow-y-auto py-2">
        {messages.map((m) => (
          <MessageView
            key={m.seq}
            message={m}
            author={members.get(m.authorId)}
            me={me}
            members={members}
            onReact={onReact}
          />
        ))}
        {[...approvals]
          .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
          .map((a) => (
            <ApprovalCard
              key={a.id}
              approval={a}
              agent={members.get(a.agentId)}
              decidedBy={a.decidedBy ? members.get(a.decidedBy) : undefined}
              onDecide={onDecide}
            />
          ))}
      </div>
      <Composer
        handles={handles}
        placeholder="Reply…"
        onSend={async (body) => {
          await api.post(channel, body, rootSeq);
        }}
        onTyping={onTyping}
        typing={typing}
      />
    </aside>
  );
}
