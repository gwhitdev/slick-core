import type {
  AgentConfig,
  ApprovalDto,
  LauncherInfo,
  MessageDto,
  PresenceMember,
  RunEvent,
  ServerFrame,
  TaskDto,
} from "@slick/shared";

export type Connection = "connecting" | "live" | "offline";

export interface ChannelState {
  /** Every message we hold, top-level and replies, in seq order, no duplicates. */
  messages: MessageDto[];
  presence: PresenceMember[];
  runs: Record<string, RunEvent>;
  approvals: Record<string, ApprovalDto>;
  /** Agents' settings as pushed by the server (the UI's own copy for status). */
  agentConfigs: Record<string, AgentConfig>;
  /** Global agent pause, as last pushed by the server. */
  paused: boolean;
  connection: Connection;
  error: string | null;
  /** My member id, from the server's ready frame. */
  me: string | null;
  /** Who else is typing, by member id; `at` is when we last heard (APP-58). */
  typing: Record<string, { handle: string; threadRootSeq: number | null; at: number }>;
  /** Tasks changed since we connected (the tasks panel loads the rest over REST). */
  tasks: Record<string, TaskDto>;
  /** Launchers online (APP-65), once the server has pushed them; null until then. */
  launchers: LauncherInfo[] | null;
}

export const initialChannelState: ChannelState = {
  messages: [],
  presence: [],
  runs: {},
  approvals: {},
  paused: false,
  agentConfigs: {},
  connection: "connecting",
  error: null,
  me: null,
  typing: {},
  tasks: {},
  launchers: null,
};

/** How long "is typing" lasts after the last typing frame. */
export const TYPING_MS = 6_000;

export type ChannelAction =
  | { type: "loaded"; messages: MessageDto[] }
  | { type: "connection"; connection: Connection }
  /** Drops a typing entry, unless a newer frame refreshed it since. */
  | { type: "typing.expire"; memberId: string; at: number }
  /** `at` stamps typing frames (defaults to now), so the caller can expire exactly that entry. */
  | { type: "frame"; frame: ServerFrame; at?: number };

/** Folds REST pages and socket frames into one ordered view of a channel. */
export function channelReducer(state: ChannelState, action: ChannelAction): ChannelState {
  switch (action.type) {
    case "loaded":
      return { ...state, messages: merge(state.messages, action.messages) };
    case "connection":
      return { ...state, connection: action.connection };
    case "typing.expire": {
      if (state.typing[action.memberId]?.at !== action.at) return state;
      const { [action.memberId]: _, ...typing } = state.typing;
      return { ...state, typing };
    }
    case "frame": {
      const f = action.frame;
      switch (f.type) {
        case "ready":
          return { ...state, connection: "live", error: null, me: f.member.id };
        case "typing":
          return {
            ...state,
            typing: {
              ...state.typing,
              // Strictly increasing per member, so an older expiry can't remove a newer entry.
              [f.memberId]: {
                handle: f.handle,
                threadRootSeq: f.threadRootSeq,
                at: action.at ?? Math.max(Date.now(), (state.typing[f.memberId]?.at ?? 0) + 1),
              },
            },
          };
        case "message.created": {
          const { [f.message.authorId]: _, ...typing } = state.typing;
          return { ...state, typing, messages: merge(state.messages, [f.message]) };
        }
        case "message.updated":
          return { ...state, messages: merge(state.messages, [f.message]) };
        case "backlog":
          return { ...state, messages: merge(state.messages, f.messages) };
        case "presence":
          return { ...state, presence: f.members };
        case "run.updated":
          // Progress frames carry only what changed; keep cost and errors we already have.
          return { ...state, runs: { ...state.runs, [f.run.id]: { ...state.runs[f.run.id], ...f.run } } };
        case "approvals":
          return {
            ...state,
            approvals: { ...state.approvals, ...Object.fromEntries(f.approvals.map((a) => [a.id, a])) },
          };
        case "runs":
          return { ...state, runs: { ...state.runs, ...Object.fromEntries(f.runs.map((r) => [r.id, r])) } };
        case "agent.config":
          return { ...state, agentConfigs: { ...state.agentConfigs, [f.agentId]: f.config } };
        case "control":
          return { ...state, paused: f.paused };
        case "launchers":
          return { ...state, launchers: f.launchers };
        case "task.updated":
          return { ...state, tasks: { ...state.tasks, [f.task.id]: f.task } };
        case "approval.updated":
          return { ...state, approvals: { ...state.approvals, [f.approval.id]: f.approval } };
        case "error":
          return { ...state, error: f.error };
        default:
          return state;
      }
    }
  }
}

/** Newer copies of a seq replace older ones (reply counts change). */
function merge(current: MessageDto[], incoming: MessageDto[]): MessageDto[] {
  if (incoming.length === 0) return current;
  const bySeq = new Map(current.map((m) => [m.seq, m]));
  for (const m of incoming) bySeq.set(m.seq, m);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** Handles of people typing in the channel (null) or in a thread. */
export const typingIn = (state: ChannelState, threadRootSeq: number | null) =>
  Object.values(state.typing)
    .filter((t) => t.threadRootSeq === threadRootSeq)
    .map((t) => t.handle)
    .sort();

export const lastSeqOf = (state: ChannelState) => state.messages.at(-1)?.seq ?? 0;
export const topLevel = (messages: MessageDto[]) => messages.filter((m) => m.threadRootSeq === null);
export const threadOf = (messages: MessageDto[], rootSeq: number) =>
  messages.filter((m) => m.seq === rootSeq || m.threadRootSeq === rootSeq);
export const pendingApprovals = (state: ChannelState) =>
  Object.values(state.approvals)
    .filter((a) => a.status === "pending")
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));

const ACTIVE = new Set(["queued", "running", "waiting_approval"]);
export const isActive = (r: RunEvent) => ACTIVE.has(r.status);

/** What an agent is doing right now, from the runs we know about. */
export function agentStatus(runs: RunEvent[], agentId: string): "running" | "waiting_approval" | "queued" | "idle" {
  const mine = runs.filter((r) => r.agentId === agentId && isActive(r));
  if (mine.some((r) => r.status === "waiting_approval")) return "waiting_approval";
  if (mine.some((r) => r.status === "running")) return "running";
  if (mine.some((r) => r.status === "queued")) return "queued";
  return "idle";
}
