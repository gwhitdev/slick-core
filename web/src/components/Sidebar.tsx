import { type FormEvent, useEffect, useRef, useState } from "react";
import type { ChannelInfo, Me } from "../lib/api.ts";

export function Sidebar({
  me,
  channels,
  current,
  onSelect,
  onCreate,
  onSearch,
}: {
  me: Me | null;
  channels: ChannelInfo[];
  current: string | null;
  onSelect: (name: string) => void;
  onCreate: (name: string) => Promise<void>;
  onSearch: (query: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (adding) input.current?.focus();
  }, [adding]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await onCreate(name);
      setName("");
      setAdding(false);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <nav className="flex w-60 shrink-0 flex-col bg-slate-900 text-slate-300" aria-label="Channels">
      <div className="border-b border-slate-800 px-4 py-3">
        <div className="text-lg font-bold text-white">Slick</div>
        {me && <div className="text-xs text-slate-400">@{me.handle}</div>}
      </div>
      <search>
        <form
          className="px-3 pt-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (query.trim()) onSearch(query.trim());
          }}
        >
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search"
            aria-label="Search messages"
            className="w-full rounded bg-slate-800 px-2 py-1 text-sm text-white outline-none placeholder:text-slate-500"
          />
        </form>
      </search>
      <div className="flex items-center justify-between px-4 pt-4 pb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">
        Channels
        <button
          type="button"
          aria-label="New channel"
          onClick={() => setAdding((a) => !a)}
          className="text-base hover:text-white"
        >
          +
        </button>
      </div>
      {adding && (
        <form onSubmit={submit} className="px-3 pb-2">
          <input
            ref={input}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="new-channel"
            aria-label="Channel name"
            className="w-full rounded bg-slate-800 px-2 py-1 text-sm text-white outline-none"
          />
          {error && <p className="mt-1 text-xs text-red-400">{error}</p>}
        </form>
      )}
      <ul className="flex-1 overflow-y-auto">
        {channels.map((c) => (
          <li key={c.name}>
            <button
              type="button"
              onClick={() => onSelect(c.name)}
              aria-current={c.name === current ? "page" : undefined}
              className={`w-full px-4 py-1 text-left text-sm ${c.name === current ? "bg-sky-700 text-white" : "hover:bg-slate-800"}`}
            >
              # {c.name}
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}
