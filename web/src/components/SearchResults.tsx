import { HIGHLIGHT_END, HIGHLIGHT_START, type SearchHitDto } from "@slick/shared";
import type { MemberInfo } from "../lib/api.ts";
import { MenuButton } from "./MenuButton.tsx";

/** Splits a snippet into plain text and <mark>ed matches. */
export function Snippet({ text }: { text: string }) {
  const parts = text.split(HIGHLIGHT_START);
  return (
    <>
      {parts[0]}
      {parts.slice(1).map((part, i) => {
        const end = part.indexOf(HIGHLIGHT_END);
        const hit = end === -1 ? part : part.slice(0, end);
        const rest = end === -1 ? "" : part.slice(end + HIGHLIGHT_END.length);
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts of one fixed string
          <span key={i}>
            <mark className="rounded bg-amber-200 px-0.5 text-inherit dark:bg-amber-700">{hit}</mark>
            {rest}
          </span>
        );
      })}
    </>
  );
}

const when = (iso: string) =>
  new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function SearchResults({
  query,
  results,
  error,
  members,
  onOpen,
  onClose,
  menu,
}: {
  menu?: { open: boolean; onToggle: () => void };
  query: string;
  results: SearchHitDto[] | null;
  error: string | null;
  members: Map<string, MemberInfo>;
  onOpen: (hit: SearchHitDto) => void;
  onClose: () => void;
}) {
  return (
    <section className="flex min-w-0 flex-1 flex-col" aria-label="Search results">
      <header className="flex items-center gap-3 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
        {menu && <MenuButton {...menu} />}
        <h1 className="truncate font-semibold">Results for “{query}”</h1>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close search"
          className="ml-auto text-slate-500 hover:text-slate-900 dark:hover:text-white"
        >
          ✕
        </button>
      </header>
      <div className="flex-1 overflow-y-auto">
        {error && (
          <p role="alert" className="p-4 text-sm text-red-600">
            {error}
          </p>
        )}
        {!error && results === null && <p className="p-4 text-sm text-slate-500">Searching…</p>}
        {results?.length === 0 && <p className="p-4 text-sm text-slate-500">No messages match.</p>}
        <ul>
          {results?.map((hit) => (
            <li key={`${hit.channel}:${hit.seq}`} className="border-b border-slate-100 dark:border-slate-800">
              <div className="flex gap-2 px-4 pt-2 text-xs text-slate-500">
                <span className="font-medium">#{hit.channel}</span>
                <span>@{members.get(hit.authorId)?.handle ?? "unknown"}</span>
                <span>{when(hit.createdAt)}</span>
                {hit.threadRootSeq !== null && <span>in a thread</span>}
              </div>
              <button
                type="button"
                onClick={() => onOpen(hit)}
                className="block w-full px-4 pt-1 pb-2 text-left text-sm hover:bg-slate-50 dark:hover:bg-slate-900"
              >
                <Snippet text={hit.snippet} />
              </button>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
