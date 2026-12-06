import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalCard } from "../src/components/ApprovalCard.tsx";
import { Composer } from "../src/components/Composer.tsx";
import { MessageView } from "../src/components/MessageView.tsx";

afterEach(cleanup);

const message = {
  channel: "dev",
  seq: 7,
  authorId: "m_claude",
  body: "Run `npm test` please @gareth\n\n```ts\nconst x = 1;\n```\n\n<img src=x onerror=alert(1)>",
  mentions: ["gareth"],
  createdAt: "2026-12-04T12:00:00.000Z",
  threadRootSeq: null,
  replyCount: 2,
};

describe("MessageView", () => {
  it("shows the author, an agent badge and highlighted code", () => {
    const { container } = render(
      <MessageView message={message} author={{ id: "m_claude", handle: "claude", kind: "agent" }} />,
    );
    expect(screen.getByText("claude")).toBeTruthy();
    expect(screen.getByText("agent")).toBeTruthy();
    expect(container.querySelector("pre code.hljs")).toBeTruthy();
    expect(screen.getByText("@gareth").tagName).toBe("STRONG");
  });

  it("does not render raw HTML from a message", () => {
    const { container } = render(<MessageView message={message} />);
    expect(container.querySelector("img")).toBeNull();
  });

  it("links to the thread with its reply count", () => {
    const open = vi.fn();
    render(<MessageView message={message} onOpenThread={open} />);
    fireEvent.click(screen.getByText("2 replies"));
    expect(open).toHaveBeenCalledWith(7);
  });

  it("gives people no badge", () => {
    render(<MessageView message={message} author={{ id: "m_claude", handle: "gareth", kind: "human" }} />);
    expect(screen.queryByText("agent")).toBeNull();
  });
});

describe("Composer", () => {
  const type = (value: string) => {
    const box = screen.getByLabelText("Message") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value, selectionStart: value.length } });
    return box;
  };

  it("suggests members after @ and inserts the chosen handle", () => {
    render(<Composer handles={["claude", "codex", "gareth"]} placeholder="x" onSend={() => {}} />);
    const box = type("ask @c");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["@claude", "@codex"]);
    fireEvent.keyDown(box, { key: "ArrowDown" });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box.value).toBe("ask @codex ");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("sends on Enter and clears the box", async () => {
    const onSend = vi.fn();
    render(<Composer handles={[]} placeholder="x" onSend={onSend} />);
    const box = type("hello");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("hello");
    await vi.waitFor(() => expect(box.value).toBe(""));
  });

  it("does not send on Shift+Enter or when empty", () => {
    const onSend = vi.fn();
    render(<Composer handles={[]} placeholder="x" onSend={onSend} />);
    const box = type("line one");
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    type("   ");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("closes suggestions on Escape", () => {
    render(<Composer handles={["claude"]} placeholder="x" onSend={() => {}} />);
    const box = type("@cl");
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

describe("ApprovalCard", () => {
  const approval = {
    id: "a_1",
    runId: "r_1",
    agentId: "m_claude",
    channel: "dev",
    threadRootSeq: 4,
    tool: "Bash",
    summary: "Run: npm test",
    input: '{\n  "command": "npm test"\n}',
    status: "pending" as const,
    requestedAt: "2026-12-04T12:00:00.000Z",
    decidedBy: null,
    decidedAt: null,
    note: null,
  };
  const agent = { id: "m_claude", handle: "claude", kind: "agent" as const };

  it("shows who wants what and sends Allow", () => {
    const decide = vi.fn();
    render(<ApprovalCard approval={approval} agent={agent} onDecide={decide} />);
    expect(screen.getByText("Run: npm test")).toBeTruthy();
    expect(screen.getByText(/@claude wants to use Bash/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(decide).toHaveBeenCalledWith("a_1", true, undefined);
  });

  it("asks for an optional reason on Deny", () => {
    const decide = vi.fn();
    render(<ApprovalCard approval={approval} agent={agent} onDecide={decide} />);
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    fireEvent.change(screen.getByLabelText("Reason (optional)"), { target: { value: "not on main" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm deny" }));
    expect(decide).toHaveBeenCalledWith("a_1", false, "not on main");
  });

  it("shows the outcome instead of buttons once decided", () => {
    render(
      <ApprovalCard
        approval={{ ...approval, status: "denied", note: "nope", decidedBy: "m_me" }}
        agent={agent}
        decidedBy={{ id: "m_me", handle: "gareth", kind: "human" }}
        onDecide={() => {}}
      />,
    );
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    expect(screen.getByText(/Denied by @gareth/)).toBeTruthy();
    expect(screen.getByText(/nope/)).toBeTruthy();
  });
});
