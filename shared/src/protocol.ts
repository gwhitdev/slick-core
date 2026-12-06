import type { MessageDto as Message } from "./message.ts";

/**
 * Wire protocol for channel WebSockets (runner and web UI).
 * One JSON object per frame. Plain "ping" text gets "pong" without waking the
 * Durable Object (hibernation auto-response).
 */
export type ClientFrame =
  | { type: "post"; body: string; threadRootSeq?: number }
  | { type: "resume"; afterSeq: number }
  | { type: "read"; seq: number }
  /** Agents only: the runner reports a run's state; the channel stores and broadcasts it. */
  | { type: "run"; run: RunReport }
  /** Agents only: ask a human to allow a tool call in one of the agent's runs. */
  | { type: "approval.request"; approval: ApprovalRequestDto }
  /** Humans only: allow or deny a pending approval. */
  | { type: "approval.decide"; id: string; allow: boolean; message?: string }
  /** Agents only: withdraw a pending approval (run cancelled or timed out). */
  | { type: "approval.expire"; id: string }
  /** Humans only: stop an agent's queued or running run (the runner kills it). */
  | { type: "run.cancel"; runId: string }
  /**
   * Agents only, sent by the runner on connect: any of the agent's runs in this
   * channel still marked active but not in `keep` were lost (crash, restart) and
   * are marked failed.
   */
  | { type: "runs.reconcile"; keep: string[] }
  /** Asks for what an agent needs to answer in a thread (answered with a `context` frame). */
  | { type: "context"; threadRootSeq: number }
  /** Add (on) or remove your emoji reaction to a message (APP-58). */
  | { type: "react"; seq: number; emoji: string; on: boolean }
  /** "I'm typing" in the channel (null) or a thread. Relayed to others, never stored. */
  | { type: "typing"; threadRootSeq: number | null }
  | { type: "hello" };

export interface PresenceMember {
  id: string;
  handle: string;
}

export interface MemberInfo extends PresenceMember {
  kind: "human" | "agent";
}

/** Workspace-wide agent switch (APP-52). While paused, runners cancel runs and take no new work. */
export interface ControlFrame {
  type: "control";
  paused: boolean;
  /** Member who last changed it. */
  by: string | null;
  at: string | null;
}

/** Per-agent settings, edited in the UI and applied by the agent's runner (APP-53). */
export interface AgentConfig {
  /** Working folder; the runner only accepts folders inside its own --cwd. */
  cwd?: string;
  model?: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  timeoutMin?: number;
  /** Stops just this agent, like the global pause. */
  paused?: boolean;
}

export function parseAgentConfig(raw: unknown): AgentConfig | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "config must be an object";
  const c = raw as Record<string, unknown>;
  const out: AgentConfig = {};
  const text = (k: "cwd" | "model", max: number) => {
    if (c[k] === undefined || c[k] === null || c[k] === "") return null;
    if (typeof c[k] !== "string" || (c[k] as string).length > max) return `${k} must be a string under ${max} chars`;
    out[k] = (c[k] as string).trim();
    return null;
  };
  const num = (k: "maxTurns" | "maxBudgetUsd" | "timeoutMin", max: number) => {
    if (c[k] === undefined || c[k] === null || c[k] === "") return null;
    const n = Number(c[k]);
    if (!Number.isFinite(n) || n <= 0 || n > max) return `${k} must be a number between 0 and ${max}`;
    out[k] = n;
    return null;
  };
  const problem =
    text("cwd", 500) ??
    text("model", 100) ??
    num("maxTurns", 500) ??
    num("maxBudgetUsd", 100) ??
    num("timeoutMin", 24 * 60);
  if (problem) return problem;
  if (c.paused !== undefined) {
    if (typeof c.paused !== "boolean") return "paused must be true or false";
    out.paused = c.paused;
  }
  return out;
}

/** Thread context for an agent run. */
export interface ContextFrame {
  type: "context";
  threadRootSeq: number;
  /** The root (if it exists) then the latest replies, oldest first. */
  thread: Message[];
  /** Replies in the thread in total (thread may hold fewer). */
  replyCount: number;
  /** Top-level messages just before the root, oldest first. */
  before: Message[];
  /** Authors of everything above. */
  members: MemberInfo[];
}

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";

/** What an agent sends when it wants a tool call approved. */
export interface ApprovalRequestDto {
  /** `a_` then up to 64 letters, digits, `_` or `-`. */
  id: string;
  runId: string;
  tool: string;
  /** One line for the card, e.g. "Run: npm test". */
  summary: string;
  /** The tool input as JSON text (capped). */
  input: string;
}

/** An approval as stored and shown on a card. */
export interface ApprovalDto extends ApprovalRequestDto {
  agentId: string;
  channel: string;
  threadRootSeq: number | null;
  status: ApprovalStatus;
  requestedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  /** The human's reason, if they gave one. */
  note: string | null;
}

export const APPROVAL_LIMITS = { tool: 200, summary: 500, input: 10_000, message: 1_000 } as const;

export const RUN_STATUSES = ["queued", "running", "waiting_approval", "succeeded", "failed", "cancelled"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const FINAL_RUN_STATUSES: readonly RunStatus[] = ["succeeded", "failed", "cancelled"];

/** What a runner sends about one of its runs. The agent comes from the socket's token. */
export interface RunReport {
  /** Runner-chosen id: `r_` then up to 64 letters, digits, `_` or `-`. */
  id: string;
  status: RunStatus;
  triggerSeq: number;
  threadRootSeq: number | null;
  /** e.g. "claude", "codex", "echo". */
  harness: string;
  sessionId?: string | null;
  costUsd?: number | null;
  error?: string | null;
  /** Short human-readable progress line. */
  detail?: string;
}

/** An agent run's state as broadcast to a channel. */
export interface RunEvent {
  id: string;
  agentId: string;
  status: RunStatus;
  triggerSeq: number;
  threadRootSeq: number | null;
  updatedAt: string;
  harness?: string;
  costUsd?: number | null;
  error?: string | null;
  detail?: string;
}

export const TASK_STATUSES = ["open", "in_progress", "done", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Something to do, tracked in a channel (APP-58). */
export interface TaskDto {
  /** `task_` then a random id. */
  id: string;
  channel: string;
  title: string;
  status: TaskStatus;
  assigneeId: string | null;
  createdBy: string;
  /** The message it came from, if any. */
  sourceSeq: number | null;
  createdAt: string;
  updatedAt: string;
}

// ---- launchers (APP-65) ----

/** An agent a launcher on someone's PC can start, and whether its runner is up. */
export interface LauncherAgent {
  handle: string;
  running: boolean;
}

/** A launcher connected to Slick: a process on a PC that starts and stops runners. */
export interface LauncherInfo {
  /** The launcher's member id. */
  id: string;
  handle: string;
  /** The PC's name, as the launcher reports it. */
  host: string;
  agents: LauncherAgent[];
}

/** Launcher → Slick: what it can start and what is running. Sent on connect and on every change. */
export interface LauncherStateFrame {
  type: "launcher.state";
  host: string;
  agents: LauncherAgent[];
}

/** Slick → launcher. */
export type LauncherServerFrame =
  | { type: "ready"; member: { id: string; handle: string } }
  /** A person pressed Start or Stop for one of the launcher's agents. */
  | { type: "launcher.command"; action: "start" | "stop"; agent: string; by: string }
  | { type: "error"; error: string };

export const AGENT_HANDLE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MAX_LAUNCHER_AGENTS = 50;

export function parseLauncherFrame(raw: string | ArrayBuffer): LauncherStateFrame | { error: string } {
  if (typeof raw !== "string") return { error: "Binary frames are not supported" };
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { error: "Frame is not valid JSON" };
  }
  if (typeof data !== "object" || data === null) return { error: "Frame must be a JSON object" };
  const f = data as Record<string, unknown>;
  if (f.type !== "launcher.state") return { error: `Unknown frame type: ${JSON.stringify(f.type)}` };
  if (typeof f.host !== "string" || f.host.length === 0 || f.host.length > 100)
    return { error: "host must be a short string" };
  if (!Array.isArray(f.agents) || f.agents.length > MAX_LAUNCHER_AGENTS)
    return { error: `agents must be a list of at most ${MAX_LAUNCHER_AGENTS}` };
  const agents: LauncherAgent[] = [];
  for (const a of f.agents as unknown[]) {
    const x = a as Record<string, unknown> | null;
    if (typeof x?.handle !== "string" || !AGENT_HANDLE.test(x.handle)) return { error: "agent handle is invalid" };
    if (typeof x.running !== "boolean") return { error: "agent running must be true or false" };
    agents.push({ handle: x.handle, running: x.running });
  }
  return { type: "launcher.state", host: f.host, agents };
}

export type ServerFrame =
  | { type: "ready"; channel: string; member: { id: string; handle: string }; lastSeq: number; instance: string }
  /** Launchers online, and what each can start (APP-65). Sent when any of them changes. */
  | { type: "launchers"; launchers: LauncherInfo[] }
  | { type: "message.created"; message: Message }
  /** A message changed after it was created (today: a thread root's reply count). */
  | { type: "message.updated"; message: Message }
  /** Everyone with a socket open on this channel, de-duplicated by member. */
  | { type: "presence"; members: PresenceMember[] }
  | { type: "read"; lastReadSeq: number }
  | { type: "run.updated"; run: RunEvent }
  | ContextFrame
  | ControlFrame
  /** A person asked to stop a run; the agent's runner cancels it. */
  | { type: "run.cancel"; runId: string; agentId: string; by: string }
  /** Active runs in the channel, sent on connect. */
  | { type: "runs"; runs: RunEvent[] }
  /** An agent's settings: sent to the agent's sockets on connect and to everyone when they change. */
  | { type: "agent.config"; agentId: string; config: AgentConfig }
  | { type: "approval.updated"; approval: ApprovalDto }
  /** Sent on connect: pending approvals plus recently decided ones in the channel. */
  | { type: "approvals"; approvals: ApprovalDto[] }
  | { type: "posted"; seq: number }
  /** A task in this channel was created or changed. */
  | { type: "task.updated"; task: TaskDto }
  /** Someone else is typing; clients show it for a few seconds unless it's repeated. */
  | { type: "typing"; memberId: string; handle: string; threadRootSeq: number | null }
  | { type: "backlog"; messages: Message[]; more: boolean }
  | { type: "hello"; instance: string; startedAt: string; connections: number }
  | { type: "error"; error: string };

export const PING = "ping";
export const PONG = "pong";

export function parseClientFrame(raw: string | ArrayBuffer): ClientFrame | { error: string } {
  if (typeof raw !== "string") return { error: "Binary frames are not supported" };
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { error: "Frame is not valid JSON" };
  }
  if (typeof data !== "object" || data === null) return { error: "Frame must be a JSON object" };
  const frame = data as Record<string, unknown>;
  switch (frame.type) {
    case "post": {
      if (typeof frame.body !== "string") return { error: "post needs a string body" };
      if (frame.threadRootSeq === undefined || frame.threadRootSeq === null) return { type: "post", body: frame.body };
      return isSeq(frame.threadRootSeq)
        ? { type: "post", body: frame.body, threadRootSeq: frame.threadRootSeq }
        : { error: "threadRootSeq must be a positive whole number" };
    }
    case "read":
      return typeof frame.seq === "number" && Number.isFinite(frame.seq)
        ? { type: "read", seq: Math.max(0, Math.floor(frame.seq)) }
        : { error: "read needs a numeric seq" };
    case "resume":
      return typeof frame.afterSeq === "number" && Number.isFinite(frame.afterSeq)
        ? { type: "resume", afterSeq: Math.max(0, Math.floor(frame.afterSeq)) }
        : { error: "resume needs a numeric afterSeq" };
    case "run": {
      const run = parseRunReport(frame.run);
      return typeof run === "string" ? { error: run } : { type: "run", run };
    }
    case "approval.request": {
      const a = parseApprovalRequest(frame.approval);
      return typeof a === "string" ? { error: a } : { type: "approval.request", approval: a };
    }
    case "approval.decide": {
      if (typeof frame.id !== "string" || !APPROVAL_ID.test(frame.id)) return { error: "approval id is invalid" };
      if (typeof frame.allow !== "boolean") return { error: "approval.decide needs allow: true or false" };
      if (frame.message !== undefined && typeof frame.message !== "string")
        return { error: "message must be a string" };
      const message = typeof frame.message === "string" ? frame.message.slice(0, APPROVAL_LIMITS.message) : undefined;
      return message
        ? { type: "approval.decide", id: frame.id, allow: frame.allow, message }
        : { type: "approval.decide", id: frame.id, allow: frame.allow };
    }
    case "approval.expire":
      return typeof frame.id === "string" && APPROVAL_ID.test(frame.id)
        ? { type: "approval.expire", id: frame.id }
        : { error: "approval id is invalid" };
    case "run.cancel":
      return typeof frame.runId === "string" && RUN_ID.test(frame.runId)
        ? { type: "run.cancel", runId: frame.runId }
        : { error: "run.cancel needs a run id" };
    case "runs.reconcile": {
      const keep = frame.keep;
      if (!Array.isArray(keep) || keep.length > 100 || !keep.every((k) => typeof k === "string" && RUN_ID.test(k))) {
        return { error: "runs.reconcile needs keep: a list of run ids" };
      }
      return { type: "runs.reconcile", keep: keep as string[] };
    }
    case "context":
      return isSeq(frame.threadRootSeq)
        ? { type: "context", threadRootSeq: frame.threadRootSeq }
        : { error: "context needs a threadRootSeq" };
    case "react":
      if (!isSeq(frame.seq)) return { error: "react needs a seq" };
      if (typeof frame.emoji !== "string" || frame.emoji.length > 64) return { error: "react needs an emoji" };
      if (typeof frame.on !== "boolean") return { error: "react needs on: true or false" };
      return { type: "react", seq: frame.seq, emoji: frame.emoji, on: frame.on };
    case "typing":
      if (frame.threadRootSeq === undefined || frame.threadRootSeq === null)
        return { type: "typing", threadRootSeq: null };
      return isSeq(frame.threadRootSeq)
        ? { type: "typing", threadRootSeq: frame.threadRootSeq }
        : { error: "threadRootSeq must be a positive whole number" };
    case "hello":
      return { type: "hello" };
    default:
      return { error: `Unknown frame type: ${JSON.stringify(frame.type)}` };
  }
}

function isSeq(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n > 0;
}

const RUN_ID = /^r_[A-Za-z0-9_-]{1,64}$/;
const MAX_TEXT = 2000;

function parseRunReport(raw: unknown): RunReport | string {
  if (typeof raw !== "object" || raw === null) return "run needs a run object";
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !RUN_ID.test(r.id)) return "run.id must look like r_<id>";
  if (!RUN_STATUSES.includes(r.status as RunStatus)) return `run.status must be one of ${RUN_STATUSES.join(", ")}`;
  if (!isSeq(r.triggerSeq)) return "run.triggerSeq must be a positive whole number";
  if (r.threadRootSeq !== null && !isSeq(r.threadRootSeq)) return "run.threadRootSeq must be null or a seq";
  if (typeof r.harness !== "string" || !/^[a-z0-9_-]{1,40}$/.test(r.harness)) return "run.harness is invalid";
  const run: RunReport = {
    id: r.id,
    status: r.status as RunStatus,
    triggerSeq: r.triggerSeq,
    threadRootSeq: r.threadRootSeq,
    harness: r.harness,
  };
  if (r.sessionId !== undefined) {
    if (r.sessionId !== null && (typeof r.sessionId !== "string" || r.sessionId.length > 200)) {
      return "run.sessionId is invalid";
    }
    run.sessionId = r.sessionId;
  }
  if (r.costUsd !== undefined) {
    if (r.costUsd !== null && (typeof r.costUsd !== "number" || !Number.isFinite(r.costUsd) || r.costUsd < 0)) {
      return "run.costUsd must be a non-negative number";
    }
    run.costUsd = r.costUsd;
  }
  if (r.error !== undefined) {
    if (r.error !== null && typeof r.error !== "string") return "run.error must be a string";
    run.error = r.error === null ? null : r.error.slice(0, MAX_TEXT);
  }
  if (r.detail !== undefined) {
    if (typeof r.detail !== "string") return "run.detail must be a string";
    run.detail = r.detail.slice(0, MAX_TEXT);
  }
  return run;
}

const APPROVAL_ID = /^a_[A-Za-z0-9_-]{1,64}$/;

function parseApprovalRequest(raw: unknown): ApprovalRequestDto | string {
  if (typeof raw !== "object" || raw === null) return "approval.request needs an approval object";
  const a = raw as Record<string, unknown>;
  if (typeof a.id !== "string" || !APPROVAL_ID.test(a.id)) return "approval.id must look like a_<id>";
  if (typeof a.runId !== "string" || !RUN_ID.test(a.runId)) return "approval.runId must look like r_<id>";
  for (const key of ["tool", "summary", "input"] as const) {
    if (typeof a[key] !== "string" || (a[key] as string).length === 0) return `approval.${key} must be a string`;
    if ((a[key] as string).length > APPROVAL_LIMITS[key]) return `approval.${key} is too long`;
  }
  return { id: a.id, runId: a.runId, tool: a.tool as string, summary: a.summary as string, input: a.input as string };
}
