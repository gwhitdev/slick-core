import type { AgentConfig, LauncherInfo, PresenceMember, RunEvent } from "@slick/shared";
import { useEffect, useState } from "react";
import type { Api, MemberInfo, RunInfo, TokenInfo } from "../lib/api.ts";
import { agentStatus, isActive } from "../lib/channelState.ts";

const STATUS_STYLE: Record<string, string> = {
  queued: "text-slate-500",
  running: "text-violet-600",
  waiting_approval: "text-amber-600",
  succeeded: "text-emerald-600",
  failed: "text-red-600",
  cancelled: "text-slate-500",
};

const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Side panel (APP-53): agents with their status and settings, and the channel's runs. */
export function RunsPanel({
  api,
  channel,
  members,
  presence,
  launchers: pushed,
  live,
  onStop,
  onOpenThread,
  onClose,
}: {
  api: Api;
  channel: string;
  members: Map<string, MemberInfo>;
  presence: PresenceMember[];
  /** Launchers as pushed over the socket; null until the first push (then fetched once). */
  launchers: LauncherInfo[] | null;
  live: Record<string, RunEvent>;
  onStop: (runId: string) => void;
  onOpenThread: (seq: number) => void;
  onClose: () => void;
}) {
  const [history, setHistory] = useState<RunInfo[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  useEffect(() => {
    api.runs(channel).then(setHistory, () => setHistory([]));
  }, [api, channel]);
  const [fetched, setFetched] = useState<LauncherInfo[]>([]);
  useEffect(() => {
    api.launchers().then(setFetched, () => setFetched([]));
  }, [api]);
  const launchers = pushed ?? fetched;

  // History from REST, overlaid field by field with what the socket has pushed since.
  const byId = new Map<string, RunInfo>(history.map((r) => [r.id, r]));
  for (const r of Object.values(live)) byId.set(r.id, { ...byId.get(r.id), ...r });
  const runs = [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  // Launchers are members too, but not agents anyone talks to.
  const agents = [...members.values()].filter((m) => m.kind === "agent" && m.agentType !== "launcher");
  const online = new Set(presence.map((p) => p.id));

  return (
    <aside
      className="fixed inset-0 z-30 flex flex-col bg-white md:static md:z-auto md:w-96 md:shrink-0 md:border-l md:border-slate-200 dark:bg-slate-950 md:dark:border-slate-800"
      aria-label="Agents and runs"
    >
      <header className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-800">
        <h2 className="font-semibold">Agents &amp; runs</h2>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close panel"
          className="text-slate-400 hover:text-slate-700"
        >
          ✕
        </button>
      </header>
      <div className="flex-1 overflow-y-auto">
        <section className="border-b border-slate-200 px-4 py-2 dark:border-slate-800">
          <h3 className="mb-1 text-xs font-semibold uppercase text-slate-500">Agents</h3>
          {agents.length === 0 && <p className="text-sm text-slate-400">No agents yet.</p>}
          {agents.map((a) => (
            <div key={a.id} className="py-1">
              <div className="flex flex-wrap items-center gap-2 text-sm" data-testid={`agent-${a.id}`}>
                <span
                  className={`h-2 w-2 rounded-full ${online.has(a.id) ? "bg-emerald-500" : "bg-slate-300"}`}
                  aria-hidden
                />
                <span className="font-medium">@{a.handle}</span>
                <span className="text-xs text-slate-500">{online.has(a.id) ? "online" : "offline"}</span>
                <span className="text-xs text-slate-500">· {agentStatus(runs, a.id).replace("_", " ")}</span>
                <Power api={api} handle={a.handle} online={online.has(a.id)} launchers={launchers} />
                <button
                  type="button"
                  aria-label={`Settings for @${a.handle}`}
                  onClick={() => setEditing(editing === a.id ? null : a.id)}
                  className="ml-auto text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                >
                  ⚙ Settings
                </button>
              </div>
              {editing === a.id && <AgentSettings api={api} agentId={a.id} />}
            </div>
          ))}
        </section>
        <section className="px-4 py-2">
          <h3 className="mb-1 text-xs font-semibold uppercase text-slate-500">Runs</h3>
          {runs.length === 0 && <p className="text-sm text-slate-400">No runs yet.</p>}
          <ul className="space-y-2">
            {runs.map((r) => (
              <li key={r.id} className="rounded border border-slate-200 p-2 text-sm dark:border-slate-800">
                <div className="flex items-center gap-2">
                  <span className="font-medium">@{members.get(r.agentId)?.handle ?? r.agentId}</span>
                  <span className={`text-xs ${STATUS_STYLE[r.status] ?? ""}`}>{r.status.replace("_", " ")}</span>
                  {typeof r.costUsd === "number" && (
                    <span className="text-xs text-slate-500">${r.costUsd.toFixed(4)}</span>
                  )}
                  <span className="ml-auto text-xs text-slate-400">{time(r.updatedAt)}</span>
                </div>
                {r.detail && isActive(r) && <p className="truncate text-xs text-slate-500">{r.detail}</p>}
                {r.error && <p className="text-xs text-red-600">{r.error}</p>}
                <div className="mt-1 flex gap-3 text-xs">
                  {r.threadRootSeq !== null && (
                    <button
                      type="button"
                      onClick={() => onOpenThread(r.threadRootSeq as number)}
                      className="text-sky-600 hover:underline"
                    >
                      Open thread
                    </button>
                  )}
                  {isActive(r) && (
                    <button
                      type="button"
                      aria-label={`Stop run ${r.id}`}
                      onClick={() => onStop(r.id)}
                      className="text-red-600 hover:underline"
                    >
                      ■ Stop
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </aside>
  );
}

const NUMBERS = [
  ["maxTurns", "Max turns"],
  ["maxBudgetUsd", "Max budget (USD)"],
  ["timeoutMin", "Timeout (minutes)"],
] as const;

function AgentSettings({ api, agentId }: { api: Api; agentId: string }) {
  const [config, setConfig] = useState<AgentConfig | null>(null);
  const [tokens, setTokens] = useState<TokenInfo[]>([]);
  const [label, setLabel] = useState("");
  const [issued, setIssued] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const loadTokens = () => api.tokens(agentId).then(setTokens, () => setTokens([]));
  useEffect(() => {
    api.agentConfig(agentId).then(setConfig, () => setConfig({}));
    api.tokens(agentId).then(setTokens, () => setTokens([]));
  }, [api, agentId]);
  if (!config) return <p className="py-1 text-xs text-slate-400">Loading…</p>;

  const set = (k: keyof AgentConfig, v: string | boolean) =>
    setConfig((c) => {
      const next: Record<string, unknown> = { ...c };
      if (v === "" || v === false) delete next[k];
      else next[k] = typeof v === "boolean" || k === "cwd" || k === "model" ? v : Number(v);
      return next as AgentConfig;
    });
  const field = "w-full rounded border border-slate-300 bg-transparent px-2 py-0.5 text-xs dark:border-slate-700";

  return (
    <div className="mt-1 space-y-2 rounded bg-slate-50 p-2 text-xs dark:bg-slate-900">
      <form
        className="space-y-1"
        onSubmit={(e) => {
          e.preventDefault();
          api.setAgentConfig(agentId, config).then(
            (saved) => {
              setConfig(saved);
              setNote("Saved. Runners pick this up straight away.");
            },
            (err: Error) => setNote(err.message),
          );
        }}
      >
        {(
          [
            ["cwd", "Working folder"],
            ["model", "Model"],
          ] as const
        ).map(([k, text]) => (
          <label key={k} className="block">
            {text}
            <input className={field} value={config[k] ?? ""} onChange={(e) => set(k, e.target.value)} />
          </label>
        ))}
        {NUMBERS.map(([k, text]) => (
          <label key={k} className="block">
            {text}
            <input
              type="number"
              min="0"
              step="any"
              className={field}
              value={config[k] ?? ""}
              onChange={(e) => set(k, e.target.value)}
            />
          </label>
        ))}
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={config.paused ?? false} onChange={(e) => set("paused", e.target.checked)} />
          Paused (stop this agent only)
        </label>
        <button
          type="submit"
          className="rounded bg-slate-800 px-2 py-0.5 text-white dark:bg-slate-200 dark:text-slate-900"
        >
          Save settings
        </button>
        {note && <p className="text-slate-500">{note}</p>}
      </form>
      <div>
        <h4 className="font-semibold">Tokens</h4>
        <ul>
          {tokens
            .filter((t) => !t.revokedAt)
            .map((t) => (
              <li key={t.id} className="flex items-center gap-2">
                <span>{t.label || t.id}</span>
                <span className="text-slate-400">{new Date(t.createdAt).toLocaleDateString()}</span>
                <button
                  type="button"
                  aria-label={`Revoke token ${t.label || t.id}`}
                  className="ml-auto text-red-600 hover:underline"
                  onClick={() => api.revokeToken(t.id).then(loadTokens, (err: Error) => setNote(err.message))}
                >
                  Revoke
                </button>
              </li>
            ))}
        </ul>
        <form
          className="mt-1 flex gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            api.issueToken(agentId, label).then(
              (t) => {
                setIssued(t.token);
                setLabel("");
                loadTokens();
              },
              (err: Error) => setNote(err.message),
            );
          }}
        >
          <input
            aria-label="New token label"
            placeholder="label, e.g. laptop"
            className={field}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
          <button type="submit" className="shrink-0 rounded border border-slate-300 px-2 dark:border-slate-700">
            Issue token
          </button>
        </form>
        {issued && (
          <p data-testid="new-token" className="mt-1 break-all rounded bg-amber-50 p-1 dark:bg-amber-950">
            Copy this now; it won't be shown again: <code>{issued}</code>
          </p>
        )}
      </div>
    </div>
  );
}

/** Start / Stop for an agent whose runner a launcher on some PC manages (APP-65). */
function Power({
  api,
  handle,
  online,
  launchers,
}: {
  api: Api;
  handle: string;
  online: boolean;
  launchers: LauncherInfo[];
}) {
  const [pending, setPending] = useState<{ action: "start" | "stop"; running: boolean; host: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const launcher = launchers.find((l) => l.agents.some((x) => x.handle === handle));
  const running = launcher?.agents.find((x) => x.handle === handle)?.running ?? false;
  // A pending action clears as soon as the launcher reports a different state.
  useEffect(() => {
    if (pending && pending.running !== running) setPending(null);
  }, [pending, running]);

  if (!launcher) {
    return online ? null : (
      <span className="text-xs text-slate-400" title="Start this agent's runner on its PC, or add it to a launcher">
        · no launcher
      </span>
    );
  }
  const act = (action: "start" | "stop") => {
    setError(null);
    (action === "start" ? api.startAgent(handle) : api.stopAgent(handle)).then(
      ({ host }) => setPending({ action, running, host }),
      (err: Error) => setError(err.message),
    );
  };
  return (
    <>
      {pending ? (
        <span className="text-xs text-slate-500">
          · {pending.action === "start" ? "starting" : "stopping"} on {pending.host}…
        </span>
      ) : running ? (
        <button
          type="button"
          aria-label={`Stop @${handle}`}
          title={`Stop its runner on ${launcher.host}`}
          onClick={() => act("stop")}
          className="text-xs text-red-600 hover:underline"
        >
          ■ Stop
        </button>
      ) : (
        !online && (
          <button
            type="button"
            aria-label={`Start @${handle}`}
            title={`Start its runner on ${launcher.host}`}
            onClick={() => act("start")}
            className="text-xs text-emerald-700 hover:underline"
          >
            ▶ Start
          </button>
        )
      )}
      {error && <span className="basis-full text-xs text-red-600">{error}</span>}
    </>
  );
}
