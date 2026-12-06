import type { MessageDto } from "@slick/shared";
import { useState } from "react";
import Markdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import type { MemberInfo } from "../lib/api.ts";

const QUICK_REACTIONS = ["👍", "❤️", "😄", "🎉", "👀", "✅", "❌", "🚀"];

const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function KindBadge({ kind }: { kind: "human" | "agent" }) {
  return kind === "agent" ? (
    <span className="rounded bg-violet-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-violet-700 dark:bg-violet-900/50 dark:text-violet-300">
      agent
    </span>
  ) : null;
}

/** One message: author, agent badge, time, markdown body (no raw HTML), thread link. */
export function MessageView({
  message,
  author,
  onOpenThread,
  me = null,
  members,
  onReact,
  onMakeTask,
}: {
  message: MessageDto;
  author?: MemberInfo;
  onOpenThread?: (seq: number) => void;
  /** My member id, to show which reactions are mine. */
  me?: string | null;
  members?: Map<string, MemberInfo>;
  /** Without it, reactions are shown but can't be changed. */
  onReact?: (seq: number, emoji: string, on: boolean) => void;
  /** Offers "Make task" in the hover toolbar. */
  onMakeTask?: (message: MessageDto) => void;
}) {
  const [picking, setPicking] = useState(false);
  const reactions = message.reactions ?? [];
  const handle = author?.handle ?? message.authorId;
  return (
    <article className="group relative px-4 py-2 hover:bg-slate-50 dark:hover:bg-slate-900" data-seq={message.seq}>
      <header className="flex items-baseline gap-2">
        <span className="font-semibold">{handle}</span>
        {author && <KindBadge kind={author.kind} />}
        <time className="text-xs text-slate-400" dateTime={message.createdAt}>
          {time(message.createdAt)}
        </time>
      </header>
      <div className="prose prose-sm max-w-none break-words dark:prose-invert prose-code:before:content-none prose-code:after:content-none [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-slate-100 [&_pre]:p-3 dark:[&_pre]:bg-slate-900">
        <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]} components={{ a: ExternalLink }}>
          {highlightMentions(message.body)}
        </Markdown>
      </div>
      {reactions.length > 0 && (
        <div className="mt-1 flex flex-wrap items-center gap-1">
          {reactions.map((r) => {
            const mine = me !== null && r.memberIds.includes(me);
            const who = r.memberIds.map((id) => `@${members?.get(id)?.handle ?? id}`).join(", ");
            return (
              <button
                key={r.emoji}
                type="button"
                aria-pressed={mine}
                aria-label={`${r.emoji} ${r.memberIds.length}, by ${who}`}
                title={who}
                disabled={!onReact}
                onClick={() => onReact?.(message.seq, r.emoji, !mine)}
                className={`rounded-full border px-2 py-0.5 text-xs ${
                  mine
                    ? "border-sky-400 bg-sky-50 dark:border-sky-600 dark:bg-sky-950"
                    : "border-slate-200 hover:border-slate-400 dark:border-slate-700"
                }`}
              >
                {r.emoji} {r.memberIds.length}
              </button>
            );
          })}
        </div>
      )}
      {(onReact || onMakeTask) && (
        <span className="absolute top-1 right-4 flex gap-1">
          {onMakeTask && (
            <button
              type="button"
              aria-label="Make task"
              title="Make a task from this message"
              onClick={() => onMakeTask(message)}
              className="rounded border border-slate-200 bg-white px-1.5 text-sm text-slate-500 opacity-0 hover:border-slate-400 group-hover:opacity-100 focus:opacity-100 dark:border-slate-700 dark:bg-slate-900"
            >
              ☑
            </button>
          )}
          {onReact && (
            <button
              type="button"
              aria-label="Add reaction"
              aria-expanded={picking}
              onClick={() => setPicking(!picking)}
              className={`rounded border border-slate-200 bg-white px-1.5 text-sm text-slate-500 hover:border-slate-400 dark:border-slate-700 dark:bg-slate-900 ${
                picking ? "" : "opacity-0 group-hover:opacity-100 focus:opacity-100"
              }`}
            >
              ☺+
            </button>
          )}
          {onReact && picking && (
            <span className="absolute top-full right-0 z-10 mt-1 flex gap-1 rounded border border-slate-200 bg-white p-1 shadow dark:border-slate-700 dark:bg-slate-900">
              {QUICK_REACTIONS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  aria-label={`React with ${emoji}`}
                  onClick={() => {
                    setPicking(false);
                    const mine = reactions.find((r) => r.emoji === emoji)?.memberIds.includes(me ?? "");
                    onReact(message.seq, emoji, !mine);
                  }}
                  className="rounded px-1 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  {emoji}
                </button>
              ))}
            </span>
          )}
        </span>
      )}
      {onOpenThread && message.threadRootSeq === null && (
        <button
          type="button"
          onClick={() => onOpenThread(message.seq)}
          className={`mt-1 text-xs text-sky-600 hover:underline dark:text-sky-400 ${message.replyCount ? "" : "opacity-0 group-hover:opacity-100 focus:opacity-100"}`}
        >
          {message.replyCount
            ? `${message.replyCount} ${message.replyCount === 1 ? "reply" : "replies"}`
            : "Reply in thread"}
        </button>
      )}
    </article>
  );
}

function ExternalLink(props: React.AnchorHTMLAttributes<HTMLAnchorElement>) {
  return <a {...props} target="_blank" rel="noopener noreferrer" className="text-sky-600 underline" />;
}

/** Bolds @handles outside code spans so mentions stand out. */
function highlightMentions(body: string): string {
  return body
    .split(/(```[\s\S]*?```|`[^`]*`)/)
    .map((part, i) => (i % 2 ? part : part.replace(/(^|[^\w.`*])@([a-z0-9][a-z0-9_-]{0,39})/gi, "$1**@$2**")))
    .join("");
}
