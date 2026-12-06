import type { SearchHitDto } from "@slick/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ChannelView } from "./components/ChannelView.tsx";
import { SearchResults } from "./components/SearchResults.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { type Api, type ChannelInfo, httpApi, type Me, type MemberInfo } from "./lib/api.ts";
import type { OpenSocket } from "./lib/useChannel.ts";

const fromHash = () => decodeURIComponent(location.hash.replace(/^#\/?/, "")) || null;

export function App({ api = httpApi, openSocket }: { api?: Api; openSocket?: OpenSocket }) {
  const [me, setMe] = useState<Me | null>(null);
  const [members, setMembers] = useState<MemberInfo[]>([]);
  const [channels, setChannels] = useState<ChannelInfo[]>([]);
  const [current, setCurrent] = useState<string | null>(fromHash());
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState<{ query: string; results: SearchHitDto[] | null; error: string | null } | null>(
    null,
  );
  /** A thread to open when the channel view mounts (from a search result); `n` remounts the view. */
  /** The channel list as a drawer, on small screens. */
  const [navOpen, setNavOpen] = useState(false);
  const menu = { open: navOpen, onToggle: () => setNavOpen((o) => !o) };
  const [jump, setJump] = useState<{ channel: string; thread: number; n: number } | null>(null);

  const refresh = useCallback(async () => {
    const [m, ms, cs] = await Promise.all([api.me(), api.members(), api.channels()]);
    setMe(m);
    setMembers(ms);
    setChannels(cs);
    setCurrent((c) => (c && cs.some((x) => x.name === c) ? c : (cs[0]?.name ?? null)));
  }, [api]);

  const load = useCallback(() => {
    refresh().then(
      () => setError(null),
      (e) => setError(e instanceof Error ? e.message : String(e)),
    );
  }, [refresh]);

  useEffect(() => {
    load();
    const onHash = () => setCurrent(fromHash());
    addEventListener("hashchange", onHash);
    // Installed app opened offline: try again as soon as the connection is back.
    addEventListener("online", load);
    return () => {
      removeEventListener("hashchange", onHash);
      removeEventListener("online", load);
    };
  }, [load]);

  const select = (name: string) => {
    setCurrent(name);
    history.replaceState(null, "", `#${encodeURIComponent(name)}`);
    const c = channels.find((x) => x.name === name);
    if (c && !c.joined) api.joinChannel(name).catch(() => {});
  };

  const runSearch = (query: string) => {
    setSearch({ query, results: null, error: null });
    api.search(query).then(
      (results) => setSearch((s) => (s?.query === query ? { ...s, results } : s)),
      (e) => setSearch((s) => (s?.query === query ? { ...s, error: e instanceof Error ? e.message : String(e) } : s)),
    );
  };

  const openHit = (hit: SearchHitDto) => {
    setSearch(null);
    select(hit.channel);
    setJump((j) => ({ channel: hit.channel, thread: hit.threadRootSeq ?? hit.seq, n: (j?.n ?? 0) + 1 }));
  };

  const create = async (name: string) => {
    const created = await api.createChannel(name, "");
    await refresh();
    select(created.name);
  };

  const memberMap = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);
  const channel = channels.find((c) => c.name === current) ?? null;
  // A search jump only applies to the channel it was for (the hash can change the channel too).
  const jumpHere = jump && jump.channel === channel?.name ? jump : null;

  if (error) {
    const unreachable = /failed to fetch|network|load failed/i.test(error);
    return (
      <main className="mx-auto max-w-md p-8">
        <h1 className="text-xl font-semibold">Slick</h1>
        <p className="mt-2 text-sm text-red-600" role="alert">
          {unreachable
            ? "Can't reach Slick. Check your connection; it will retry when you're back online."
            : `Couldn't load Slick: ${error}`}
        </p>
        <button
          type="button"
          onClick={load}
          className="mt-4 rounded border border-slate-300 px-3 py-1 text-sm hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-800"
        >
          Retry
        </button>
      </main>
    );
  }

  return (
    <div className="flex h-dvh">
      <div
        data-testid="nav"
        className={`${navOpen ? "fixed inset-0 z-40 flex" : "hidden"} md:static md:z-auto md:flex`}
      >
        <Sidebar
          me={me}
          channels={channels}
          current={current}
          onSelect={(name) => {
            setSearch(null);
            setJump(null);
            setNavOpen(false);
            select(name);
          }}
          onCreate={create}
          onSearch={(q) => {
            setNavOpen(false);
            runSearch(q);
          }}
        />
        <button
          type="button"
          aria-label="Close channels menu"
          onClick={() => setNavOpen(false)}
          className="flex-1 bg-black/40 md:hidden"
        />
      </div>
      {search ? (
        <SearchResults {...search} members={memberMap} onOpen={openHit} onClose={() => setSearch(null)} menu={menu} />
      ) : channel ? (
        <ChannelView
          key={`${channel.name}:${jumpHere?.n ?? 0}`}
          api={api}
          channel={channel}
          members={memberMap}
          openSocket={openSocket}
          initialThread={jumpHere?.thread ?? null}
          menu={menu}
        />
      ) : (
        <main className="flex flex-1 items-center justify-center text-slate-400">Loading…</main>
      )}
    </div>
  );
}
