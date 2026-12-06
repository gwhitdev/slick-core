import type { MessageDto, ServerFrame, TaskDto } from "@slick/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.tsx";
import type { Api } from "../src/lib/api.ts";
import type { SocketLike } from "../src/lib/useChannel.ts";

afterEach(cleanup);

const msg = (seq: number, body: string, extra: Partial<MessageDto> = {}): MessageDto => ({
  channel: "general",
  seq,
  authorId: "m_claude",
  body,
  mentions: [],
  createdAt: "2026-12-04T12:00:00.000Z",
  threadRootSeq: null,
  replyCount: 0,
  ...extra,
});

const task = (id: string, title: string, extra: Partial<TaskDto> = {}): TaskDto => ({
  id,
  channel: "general",
  title,
  status: "open",
  assigneeId: null,
  createdBy: "m_me",
  sourceSeq: null,
  createdAt: "2026-12-04T12:00:00.000Z",
  updatedAt: "2026-12-04T12:00:00.000Z",
  ...extra,
});

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: string[] = [];
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  frame(f: ServerFrame) {
    act(() => this.onmessage?.({ data: JSON.stringify(f) }));
  }
}

function setup() {
  const sockets: FakeSocket[] = [];
  const api: Api = {
    me: async () => ({ id: "m_me", handle: "gareth", kind: "human" }),
    members: async () => [
      { id: "m_me", handle: "gareth", kind: "human" },
      { id: "m_claude", handle: "claude", kind: "agent" },
      { id: "m_launcher", handle: "launcher", kind: "agent", agentType: "launcher" },
    ],
    channels: async () => [
      { name: "general", topic: "All of us", createdAt: "", joined: true },
      { name: "dev", topic: "", createdAt: "", joined: false },
    ],
    createChannel: vi.fn(),
    joinChannel: vi.fn(async () => {}),
    latest: vi.fn(async () => ({
      messages: [
        msg(1, "first", { reactions: [{ emoji: "👍", memberIds: ["m_claude"] }] }),
        msg(2, "second", { replyCount: 1 }),
      ],
      lastSeq: 3,
    })),
    thread: vi.fn(async () => [msg(2, "second", { replyCount: 1 }), msg(3, "in thread", { threadRootSeq: 2 })]),
    post: vi.fn(async (_c: string, body: string) => msg(9, body)),
    setPaused: vi.fn(async (paused: boolean) => ({ type: "control" as const, paused, by: "m_me", at: "" })),
    runs: vi.fn(async () => [
      {
        id: "r_old",
        agentId: "m_claude",
        status: "failed" as const,
        triggerSeq: 1,
        threadRootSeq: 1,
        updatedAt: "2026-12-04T11:00:00.000Z",
        costUsd: 0.0123,
        error: "Budget exceeded",
      },
    ]),
    agentConfig: vi.fn(async () => ({ model: "sonnet", maxBudgetUsd: 2 })),
    setAgentConfig: vi.fn(async (_id: string, config) => config),
    tokens: vi.fn(async () => [{ id: "t_1", label: "laptop", createdAt: "2026-12-01T00:00:00.000Z", revokedAt: null }]),
    issueToken: vi.fn(async () => ({ tokenId: "t_2", token: "slk_secret" })),
    revokeToken: vi.fn(async () => {}),
    tasks: vi.fn(async () => [task("task_1", "Fix login", { assigneeId: "m_claude" })]),
    createTask: vi.fn(async (_c: string, input: { title: string; assignee?: string | null; sourceSeq?: number }) =>
      task("task_2", input.title, { sourceSeq: input.sourceSeq ?? null }),
    ),
    launchers: vi.fn(async () => []),
    startAgent: vi.fn(async () => ({ host: "GARETH-PC" })),
    stopAgent: vi.fn(async () => ({ host: "GARETH-PC" })),
    updateTask: vi.fn(async (id: string, patch: Record<string, unknown>) => task(id, "Fix login", patch)),
    search: vi.fn(async () => [
      {
        ...msg(3, "in thread about the deploy", { channel: "dev", threadRootSeq: 2 }),
        snippet: "in thread about the deploy",
      },
    ]),
  };
  const openSocket = vi.fn(() => {
    const s = new FakeSocket();
    sockets.push(s);
    return s;
  });
  render(<App api={api} openSocket={openSocket} />);
  return { api, sockets, openSocket };
}

describe("App", () => {
  it("lists channels and shows the latest top-level messages", async () => {
    setup();
    expect(await screen.findByText("first")).toBeTruthy();
    expect(screen.getByText("second")).toBeTruthy();
    expect(screen.queryByText("in thread")).toBeNull();
    expect(screen.getByRole("button", { name: "# dev" })).toBeTruthy();
    expect(screen.getByText("All of us")).toBeTruthy();
  });

  it("goes live on ready and shows pushed messages", async () => {
    const { sockets } = setup();
    await screen.findByText("first");
    const ws = sockets[0]!;
    ws.open();
    ws.frame({
      type: "ready",
      channel: "general",
      member: { id: "m_me", handle: "gareth" },
      lastSeq: 2,
      instance: "i",
    });
    expect(screen.getByTestId("connection").textContent).toBe("live");
    ws.frame({ type: "message.created", message: msg(4, "pushed live") });
    expect(screen.getByText("pushed live")).toBeTruthy();
    await waitFor(() => expect(ws.sent).toContain(JSON.stringify({ type: "read", seq: 4 })));
  });

  it("posts what you type", async () => {
    const { api } = setup();
    await screen.findByText("first");
    const box = screen.getByLabelText("Message");
    fireEvent.change(box, { target: { value: "hi @claude, thanks", selectionStart: 18 } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("general", "hi @claude, thanks"));
  });

  it("opens a thread and replies in it", async () => {
    const { api } = setup();
    fireEvent.click(await screen.findByText("1 reply"));
    expect(await screen.findByText("in thread")).toBeTruthy();
    const boxes = screen.getAllByLabelText("Message");
    fireEvent.change(boxes[1]!, { target: { value: "me too", selectionStart: 6 } });
    fireEvent.keyDown(boxes[1]!, { key: "Enter" });
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("general", "me too", 2));
  });

  it("joins a channel when you open it", async () => {
    const { api, openSocket } = setup();
    await screen.findByText("first");
    fireEvent.click(screen.getByRole("button", { name: "# dev" }));
    await waitFor(() => expect(api.joinChannel).toHaveBeenCalledWith("dev"));
    await waitFor(() => expect(openSocket).toHaveBeenCalledWith("dev"));
  });

  it("shows an error when the API is unreachable", async () => {
    render(
      <App
        api={{
          ...({} as Api),
          me: async () => Promise.reject(new Error("unauthorized")),
          members: async () => [],
          channels: async () => [],
        }}
        openSocket={() => new FakeSocket()}
      />,
    );
    expect((await screen.findByRole("alert")).textContent).toMatch(/unauthorized/);
  });

  it("says when Slick can't be reached and retries, by hand or when back online (APP-59)", async () => {
    let up = false;
    const me = vi.fn(async () => {
      if (!up) throw new TypeError("Failed to fetch");
      return { id: "m_me", handle: "gareth", kind: "human" as const };
    });
    render(
      <App
        api={{
          ...({} as Api),
          me,
          members: async () => [],
          channels: async () => [],
        }}
        openSocket={() => new FakeSocket()}
      />,
    );
    expect((await screen.findByRole("alert")).textContent).toMatch(/can't reach slick/i);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(me).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("alert")).toBeTruthy();
    up = true;
    act(() => {
      dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(me).toHaveBeenCalledTimes(3);
  });

  it("pauses and resumes all agents", async () => {
    const { api, sockets } = setup();
    await screen.findByText("first");
    const ws = sockets[0]!;
    ws.open();
    ws.frame({ type: "control", paused: false, by: null, at: null });
    fireEvent.click(screen.getByRole("button", { name: /pause all agents/i }));
    await waitFor(() => expect(api.setPaused).toHaveBeenCalledWith(true));
    ws.frame({ type: "control", paused: true, by: "m_me", at: "" });
    expect(screen.getByText(/agents are paused/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /resume agents/i }));
    await waitFor(() => expect(api.setPaused).toHaveBeenCalledWith(false));
  });

  it("lists runs with cost and errors, and stops an active run", async () => {
    const { sockets } = setup();
    await screen.findByText("first");
    const ws = sockets[0]!;
    ws.open();
    ws.frame({ type: "presence", members: [{ id: "m_claude", handle: "claude" }] } as ServerFrame);
    ws.frame({
      type: "runs",
      runs: [
        {
          id: "r_live",
          agentId: "m_claude",
          status: "running",
          triggerSeq: 2,
          threadRootSeq: 2,
          updatedAt: "2026-12-04T12:00:00.000Z",
        },
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: "Agents and runs" }));
    const panel = await screen.findByRole("complementary", { name: "Agents and runs" });
    expect(await within(panel).findByText("Budget exceeded")).toBeTruthy();
    expect(within(panel).getByText("$0.0123")).toBeTruthy();
    expect(within(panel).getByTestId("agent-m_claude").textContent).toMatch(/online.*running/);
    fireEvent.click(within(panel).getByRole("button", { name: "Stop run r_live" }));
    expect(ws.sent).toContain(JSON.stringify({ type: "run.cancel", runId: "r_live" }));
    ws.frame({
      type: "run.updated",
      run: {
        id: "r_live",
        agentId: "m_claude",
        status: "cancelled",
        triggerSeq: 2,
        threadRootSeq: 2,
        updatedAt: "2026-12-04T12:01:00.000Z",
      },
    });
    expect(within(panel).queryByRole("button", { name: "Stop run r_live" })).toBeNull();
    expect(within(panel).getByTestId("agent-m_claude").textContent).toMatch(/idle/);
  });

  it("starts and stops agents through the launcher on their PC (APP-65)", async () => {
    const { api, sockets } = setup();
    await screen.findByText("first");
    const ws = sockets[0]!;
    ws.open();
    fireEvent.click(screen.getByRole("button", { name: "Agents and runs" }));
    const panel = await screen.findByRole("complementary", { name: "Agents and runs" });
    // Launchers aren't agents you work with, so they aren't listed.
    expect(within(panel).queryByTestId("agent-m_launcher")).toBeNull();
    const row = () => within(panel).getByTestId("agent-m_claude");
    await waitFor(() => expect(api.launchers).toHaveBeenCalled());
    expect(row().textContent).toMatch(/no launcher/i);
    expect(within(panel).queryByRole("button", { name: "Start @claude" })).toBeNull();

    const launcher = (running: boolean) =>
      ws.frame({
        type: "launchers",
        launchers: [
          { id: "m_launcher", handle: "launcher", host: "GARETH-PC", agents: [{ handle: "claude", running }] },
        ],
      });
    launcher(false);
    fireEvent.click(within(panel).getByRole("button", { name: "Start @claude" }));
    await waitFor(() => expect(api.startAgent).toHaveBeenCalledWith("claude"));
    expect(row().textContent).toMatch(/starting on GARETH-PC/i);

    launcher(true);
    ws.frame({ type: "presence", members: [{ id: "m_claude", handle: "claude" }] } as ServerFrame);
    expect(row().textContent).toMatch(/online/);
    fireEvent.click(within(panel).getByRole("button", { name: "Stop @claude" }));
    await waitFor(() => expect(api.stopAgent).toHaveBeenCalledWith("claude"));

    (api.startAgent as any).mockRejectedValueOnce(new Error("No launcher online can start @claude"));
    launcher(false);
    ws.frame({ type: "presence", members: [] } as ServerFrame);
    fireEvent.click(within(panel).getByRole("button", { name: "Start @claude" }));
    expect(await within(panel).findByText(/No launcher online/)).toBeTruthy();
  });

  it("edits an agent's settings and manages its tokens", async () => {
    const { api } = setup();
    await screen.findByText("first");
    fireEvent.click(screen.getByRole("button", { name: "Agents and runs" }));
    const panel = await screen.findByRole("complementary", { name: "Agents and runs" });
    fireEvent.click(within(panel).getByRole("button", { name: "Settings for @claude" }));
    const model = (await within(panel).findByLabelText("Model")) as HTMLInputElement;
    await waitFor(() => expect(model.value).toBe("sonnet"));
    fireEvent.change(model, { target: { value: "opus" } });
    fireEvent.change(within(panel).getByLabelText("Max turns"), { target: { value: "20" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Save settings" }));
    await waitFor(() =>
      expect(api.setAgentConfig).toHaveBeenCalledWith("m_claude", { model: "opus", maxBudgetUsd: 2, maxTurns: 20 }),
    );
    expect(await within(panel).findByText("laptop")).toBeTruthy();
    fireEvent.click(within(panel).getByRole("button", { name: "Revoke token laptop" }));
    await waitFor(() => expect(api.revokeToken).toHaveBeenCalledWith("t_1"));
    fireEvent.change(within(panel).getByLabelText("New token label"), { target: { value: "ci" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Issue token" }));
    await waitFor(() => expect(api.issueToken).toHaveBeenCalledWith("m_claude", "ci"));
    expect((await within(panel).findByTestId("new-token")).textContent).toContain("slk_secret");
  });

  it("searches messages and opens the thread a result is in (APP-58)", async () => {
    const { api } = setup();
    await screen.findByText("first");
    fireEvent.change(screen.getByLabelText("Search messages"), { target: { value: "deploy" } });
    fireEvent.submit(screen.getByLabelText("Search messages").closest("form")!);
    const results = await screen.findByRole("region", { name: "Search results" });
    expect(api.search).toHaveBeenCalledWith("deploy");
    expect(within(results).getByText("deploy").tagName).toBe("MARK");
    expect(within(results).getByText("#dev")).toBeTruthy();
    fireEvent.click(within(results).getByRole("button", { name: /in thread about the/ }));
    await screen.findByRole("complementary", { name: "Thread" });
    expect(api.thread).toHaveBeenCalledWith("dev", 2);
    expect(screen.getByRole("button", { name: "# dev" }).getAttribute("aria-current")).toBe("page");
    expect(screen.queryByRole("region", { name: "Search results" })).toBeNull();

    // Moving to another channel by URL doesn't carry the thread along.
    act(() => {
      location.hash = "#general";
      dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await screen.findByText("first");
    expect(screen.queryByRole("complementary", { name: "Thread" })).toBeNull();
  });

  it("toggles reactions and adds new ones from the picker (APP-58)", async () => {
    const { sockets } = setup();
    await screen.findByText("first");
    const ws = sockets[0]!;
    ws.open();
    ws.frame({
      type: "ready",
      channel: "general",
      member: { id: "m_me", handle: "gareth" },
      lastSeq: 2,
      instance: "i",
    });
    const first = screen.getByText("first").closest("article")!;
    const thumbs = within(first).getByRole("button", { name: "👍 1, by @claude" });
    expect(thumbs.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(thumbs);
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({ type: "react", seq: 1, emoji: "👍", on: true });

    // The server's update shows my reaction as pressed; clicking again takes it off.
    ws.frame({
      type: "message.updated",
      message: msg(1, "first", { reactions: [{ emoji: "👍", memberIds: ["m_claude", "m_me"] }] }),
    });
    const mine = within(first).getByRole("button", { name: "👍 2, by @claude, @gareth" });
    expect(mine.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(mine);
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({ type: "react", seq: 1, emoji: "👍", on: false });

    fireEvent.click(within(first).getByRole("button", { name: "Add reaction" }));
    fireEvent.click(within(first).getByRole("button", { name: "React with 🎉" }));
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({ type: "react", seq: 1, emoji: "🎉", on: true });
    expect(within(first).queryByRole("button", { name: "React with 🎉" })).toBeNull();
  });

  it("says who is typing, and tells others when you type (APP-58)", async () => {
    const { sockets } = setup();
    await screen.findByText("first");
    const ws = sockets[0]!;
    ws.open();
    ws.frame({
      type: "ready",
      channel: "general",
      member: { id: "m_me", handle: "gareth" },
      lastSeq: 2,
      instance: "i",
    });
    ws.frame({ type: "typing", memberId: "m_claude", handle: "claude", threadRootSeq: null });
    expect(screen.getByText("@claude is typing…")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "h", selectionStart: 1 } });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "hi", selectionStart: 2 } });
    expect(ws.sent.filter((f) => f.includes('"typing"'))).toEqual([
      JSON.stringify({ type: "typing", threadRootSeq: null }),
    ]);
  });

  it("lists, adds and completes tasks, live (APP-58)", async () => {
    const { api, sockets } = setup();
    await screen.findByText("first");
    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    const panel = await screen.findByRole("complementary", { name: "Tasks" });
    const row = (await within(panel).findByText("Fix login")).closest("li")!;
    expect(within(row).getByText("@claude")).toBeTruthy();

    fireEvent.change(within(panel).getByLabelText("New task"), { target: { value: "Write release notes" } });
    fireEvent.change(within(panel).getByLabelText("Assign to"), { target: { value: "claude" } });
    fireEvent.submit(within(panel).getByLabelText("New task").closest("form")!);
    await waitFor(() =>
      expect(api.createTask).toHaveBeenCalledWith("general", { title: "Write release notes", assignee: "claude" }),
    );
    expect(await within(panel).findByText("Write release notes")).toBeTruthy();

    fireEvent.click(within(panel).getByRole("checkbox", { name: "Done: Fix login" }));
    await waitFor(() => expect(api.updateTask).toHaveBeenCalledWith("task_1", { status: "done" }));
    await waitFor(() => expect(within(panel).queryByText("Fix login")).toBeNull());

    // Someone else's change arrives over the socket.
    sockets[0]!.open();
    sockets[0]!.frame({ type: "task.updated", task: task("task_9", "Pushed task", { status: "in_progress" }) });
    expect(within(panel).getByText("Pushed task")).toBeTruthy();
    expect(within(panel).getByText("in progress")).toBeTruthy();
  });

  it("turns a message into a task (APP-58)", async () => {
    const { api } = setup();
    await screen.findByText("first");
    const first = screen.getByText("first").closest("article")!;
    fireEvent.click(within(first).getByRole("button", { name: "Make task" }));
    await waitFor(() => expect(api.createTask).toHaveBeenCalledWith("general", { title: "first", sourceSeq: 1 }));
    expect(await screen.findByRole("complementary", { name: "Tasks" })).toBeTruthy();
  });

  it("opens the channel list as a drawer on small screens and closes it after choosing (APP-59)", async () => {
    setup();
    await screen.findByText("first");
    const menu = screen.getByRole("button", { name: "Channels menu" });
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(menu);
    expect(menu.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("nav").className).toMatch(/(^| )fixed( |$)/);
    fireEvent.click(screen.getByRole("button", { name: "# dev" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Channels menu" }).getAttribute("aria-expanded")).toBe("false"),
    );
    expect(screen.getByTestId("nav").className).toMatch(/(^| )hidden( |$)/);
  });
});
