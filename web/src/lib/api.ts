import type {
  AgentConfig,
  ControlFrame,
  LauncherInfo,
  MessageDto,
  RunEvent,
  SearchHitDto,
  TaskDto,
  TaskStatus,
} from "@slick/shared";

export interface Me {
  id: string;
  handle: string;
  kind: "human" | "agent";
}
export interface MemberInfo extends Me {
  agentType?: string | null;
}
/** A run as listed in the runs panel. */
export interface RunInfo extends RunEvent {
  sessionId?: string | null;
  createdAt?: string;
  startedAt?: string | null;
  endedAt?: string | null;
}
export interface TokenInfo {
  id: string;
  label: string;
  createdAt: string;
  revokedAt: string | null;
}
export interface ChannelInfo {
  name: string;
  topic: string;
  createdAt: string;
  joined: boolean;
}

/** What the UI needs from the server; swapped for a fake in tests. */
export interface Api {
  me(): Promise<Me>;
  members(): Promise<MemberInfo[]>;
  channels(): Promise<ChannelInfo[]>;
  createChannel(name: string, topic: string): Promise<ChannelInfo>;
  joinChannel(name: string): Promise<void>;
  latest(channel: string, limit?: number): Promise<{ messages: MessageDto[]; lastSeq: number }>;
  thread(channel: string, rootSeq: number): Promise<MessageDto[]>;
  post(channel: string, body: string, threadRootSeq?: number | null): Promise<MessageDto>;
  /** The global agent pause (APP-52). */
  setPaused(paused: boolean): Promise<ControlFrame>;
  /** Runs panel and agent settings (APP-53). */
  runs(channel: string): Promise<RunInfo[]>;
  agentConfig(agentId: string): Promise<AgentConfig>;
  setAgentConfig(agentId: string, config: AgentConfig): Promise<AgentConfig>;
  tokens(agentId: string): Promise<TokenInfo[]>;
  issueToken(agentId: string, label: string): Promise<{ tokenId: string; token: string }>;
  revokeToken(tokenId: string): Promise<void>;
  /** Launchers online and what each can start (APP-65). */
  launchers(): Promise<LauncherInfo[]>;
  /** Asks the launcher that has the agent to start or stop its runner. */
  startAgent(handle: string): Promise<{ host: string }>;
  stopAgent(handle: string): Promise<{ host: string }>;
  /** Messages in every channel, newest first. */
  search(query: string): Promise<SearchHitDto[]>;
  /** Open and in-progress tasks in a channel. */
  tasks(channel: string): Promise<TaskDto[]>;
  createTask(channel: string, input: { title: string; assignee?: string | null; sourceSeq?: number }): Promise<TaskDto>;
  updateTask(id: string, patch: { status?: TaskStatus; title?: string; assignee?: string | null }): Promise<TaskDto>;
}

export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.message ?? data.error ?? res.statusText, res.status);
  return data as T;
}

const enc = encodeURIComponent;

export const httpApi: Api = {
  me: () => call("GET", "/me"),
  members: async () => (await call<{ members: MemberInfo[] }>("GET", "/members")).members,
  channels: async () => (await call<{ channels: ChannelInfo[] }>("GET", "/channels")).channels,
  createChannel: (name, topic) => call("POST", "/channels", { name, topic }),
  joinChannel: async (name) => {
    await call("POST", `/channels/${enc(name)}/join`);
  },
  latest: (channel, limit = 50) =>
    call("GET", `/channels/${enc(channel)}/messages?before_seq=2147483647&limit=${limit}`),
  thread: async (channel, rootSeq) =>
    (await call<{ messages: MessageDto[] }>("GET", `/channels/${enc(channel)}/threads/${rootSeq}`)).messages,
  post: (channel, body, threadRootSeq) => call("POST", `/channels/${enc(channel)}/messages`, { body, threadRootSeq }),
  setPaused: (paused) => call("POST", "/control", { paused }),
  runs: async (channel) => (await call<{ runs: RunInfo[] }>("GET", `/channels/${enc(channel)}/runs`)).runs,
  agentConfig: async (id) => (await call<{ config: AgentConfig }>("GET", `/agents/${enc(id)}/config`)).config,
  setAgentConfig: async (id, config) =>
    (await call<{ config: AgentConfig }>("PUT", `/agents/${enc(id)}/config`, config)).config,
  tokens: async (id) => (await call<{ tokens: TokenInfo[] }>("GET", `/agents/${enc(id)}/tokens`)).tokens,
  issueToken: (id, label) => call("POST", `/agents/${enc(id)}/tokens`, { label }),
  revokeToken: async (tokenId) => {
    await call("DELETE", `/tokens/${enc(tokenId)}`);
  },
  launchers: async () => (await call<{ launchers: LauncherInfo[] }>("GET", "/launchers")).launchers,
  startAgent: (handle) => call("POST", `/agents/${enc(handle)}/start`),
  stopAgent: (handle) => call("POST", `/agents/${enc(handle)}/stop`),
  tasks: async (channel) => (await call<{ tasks: TaskDto[] }>("GET", `/channels/${enc(channel)}/tasks`)).tasks,
  createTask: (channel, input) => call("POST", `/channels/${enc(channel)}/tasks`, input),
  updateTask: (id, patch) => call("PATCH", `/tasks/${enc(id)}`, patch),
  search: async (query) => (await call<{ results: SearchHitDto[] }>("GET", `/search?q=${enc(query)}`)).results,
};
