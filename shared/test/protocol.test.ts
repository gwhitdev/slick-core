import { describe, expect, it } from "vitest";
import { parseAgentConfig, parseClientFrame, parseLauncherFrame } from "../src/protocol.ts";

describe("parseClientFrame", () => {
  it("parses post, resume and hello frames", () => {
    expect(parseClientFrame('{"type":"post","body":"hi"}')).toEqual({ type: "post", body: "hi" });
    expect(parseClientFrame('{"type":"resume","afterSeq":4}')).toEqual({ type: "resume", afterSeq: 4 });
    expect(parseClientFrame('{"type":"hello"}')).toEqual({ type: "hello" });
  });

  it("parses thread replies and read receipts", () => {
    expect(parseClientFrame('{"type":"post","body":"hi","threadRootSeq":3}')).toEqual({
      type: "post",
      body: "hi",
      threadRootSeq: 3,
    });
    expect(parseClientFrame('{"type":"read","seq":9}')).toEqual({ type: "read", seq: 9 });
  });

  it("clamps resume to a whole, non-negative seq", () => {
    expect(parseClientFrame('{"type":"resume","afterSeq":-3}')).toEqual({ type: "resume", afterSeq: 0 });
    expect(parseClientFrame('{"type":"resume","afterSeq":2.7}')).toEqual({ type: "resume", afterSeq: 2 });
  });

  it.each([
    ["not json", "{"],
    ["binary", new ArrayBuffer(2)],
    ["unknown type", '{"type":"delete"}'],
    ["post without body", '{"type":"post"}'],
    ["resume without seq", '{"type":"resume","afterSeq":"x"}'],
    ["post with a bad thread root", '{"type":"post","body":"x","threadRootSeq":"1"}'],
    ["read without seq", '{"type":"read"}'],
    ["run without a body", '{"type":"run"}'],
    ["context without a root", '{"type":"context"}'],
    [
      "approval request with a bad id",
      '{"type":"approval.request","approval":{"id":"x","runId":"r_1","tool":"Bash","summary":"s","input":"{}"}}',
    ],
    [
      "approval request without a summary",
      '{"type":"approval.request","approval":{"id":"a_1","runId":"r_1","tool":"Bash","input":"{}"}}',
    ],
    ["approval decision without allow", '{"type":"approval.decide","id":"a_1"}'],
    ["approval expiry with a bad id", '{"type":"approval.expire","id":"1"}'],
    [
      "run with a bad id",
      '{"type":"run","run":{"id":"x y","status":"running","triggerSeq":1,"threadRootSeq":null,"harness":"echo"}}',
    ],
    [
      "run with an unknown status",
      '{"type":"run","run":{"id":"r_1","status":"done","triggerSeq":1,"threadRootSeq":null,"harness":"echo"}}',
    ],
    [
      "run with a bad trigger",
      '{"type":"run","run":{"id":"r_1","status":"queued","triggerSeq":0,"threadRootSeq":null,"harness":"echo"}}',
    ],
    [
      "run with a negative cost",
      '{"type":"run","run":{"id":"r_1","status":"queued","triggerSeq":1,"threadRootSeq":null,"harness":"echo","costUsd":-1}}',
    ],
  ])("rejects %s", (_name, raw) => {
    expect(parseClientFrame(raw as string | ArrayBuffer)).toHaveProperty("error");
  });

  it("parses run reports from the runner", () => {
    const run = { id: "r_abc", status: "running", triggerSeq: 4, threadRootSeq: 2, harness: "claude" };
    expect(parseClientFrame(JSON.stringify({ type: "run", run }))).toEqual({ type: "run", run });
    const done = { ...run, status: "succeeded", sessionId: "s1", costUsd: 0.12, error: null, detail: "replied" };
    expect(parseClientFrame(JSON.stringify({ type: "run", run: done }))).toEqual({ type: "run", run: done });
  });

  it("parses context requests", () => {
    expect(parseClientFrame('{"type":"context","threadRootSeq":4}')).toEqual({ type: "context", threadRootSeq: 4 });
  });

  it("parses approval frames", () => {
    const approval = {
      id: "a_1",
      runId: "r_1",
      tool: "Bash",
      summary: "Run: npm test",
      input: '{"command":"npm test"}',
    };
    expect(parseClientFrame(JSON.stringify({ type: "approval.request", approval }))).toEqual({
      type: "approval.request",
      approval,
    });
    expect(parseClientFrame('{"type":"approval.decide","id":"a_1","allow":false,"message":"not now"}')).toEqual({
      type: "approval.decide",
      id: "a_1",
      allow: false,
      message: "not now",
    });
    expect(parseClientFrame('{"type":"approval.decide","id":"a_1","allow":true}')).toEqual({
      type: "approval.decide",
      id: "a_1",
      allow: true,
    });
    expect(parseClientFrame('{"type":"approval.expire","id":"a_1"}')).toEqual({ type: "approval.expire", id: "a_1" });
    const long = { ...approval, input: "x".repeat(10_001) };
    expect(parseClientFrame(JSON.stringify({ type: "approval.request", approval: long }))).toHaveProperty("error");
  });

  it("parses run cancels and reconciles", () => {
    expect(parseClientFrame('{"type":"run.cancel","runId":"r_1"}')).toEqual({ type: "run.cancel", runId: "r_1" });
    expect(parseClientFrame('{"type":"runs.reconcile","keep":["r_1"]}')).toEqual({
      type: "runs.reconcile",
      keep: ["r_1"],
    });
    expect(parseClientFrame('{"type":"run.cancel","runId":"x"}')).toHaveProperty("error");
    expect(parseClientFrame('{"type":"runs.reconcile","keep":"r_1"}')).toHaveProperty("error");
  });

  it("parses reactions and typing (APP-58)", () => {
    expect(parseClientFrame('{"type":"react","seq":3,"emoji":"👍","on":true}')).toEqual({
      type: "react",
      seq: 3,
      emoji: "👍",
      on: true,
    });
    expect(parseClientFrame('{"type":"react","seq":3,"emoji":"👍"}')).toHaveProperty("error");
    expect(parseClientFrame('{"type":"react","seq":0,"emoji":"👍","on":true}')).toHaveProperty("error");
    expect(parseClientFrame('{"type":"react","seq":3,"emoji":7,"on":true}')).toHaveProperty("error");
    expect(parseClientFrame('{"type":"typing"}')).toEqual({ type: "typing", threadRootSeq: null });
    expect(parseClientFrame('{"type":"typing","threadRootSeq":4}')).toEqual({ type: "typing", threadRootSeq: 4 });
    expect(parseClientFrame('{"type":"typing","threadRootSeq":"x"}')).toHaveProperty("error");
  });
});

describe("parseAgentConfig", () => {
  it("keeps known settings and drops blanks", () => {
    expect(
      parseAgentConfig({ cwd: " C:code ", model: "", maxTurns: "12", maxBudgetUsd: 1.5, paused: true, extra: 1 }),
    ).toEqual({ cwd: "C:code", maxTurns: 12, maxBudgetUsd: 1.5, paused: true });
  });

  it("rejects bad values", () => {
    expect(parseAgentConfig([])).toEqual(expect.any(String));
    expect(parseAgentConfig({ maxTurns: -1 })).toMatch(/maxTurns/);
    expect(parseAgentConfig({ maxBudgetUsd: 1000 })).toMatch(/maxBudgetUsd/);
    expect(parseAgentConfig({ paused: "yes" })).toMatch(/paused/);
  });
});

describe("parseLauncherFrame (APP-65)", () => {
  const frame = (o: unknown) => parseLauncherFrame(JSON.stringify(o));

  it("accepts a launcher's state", () => {
    expect(
      frame({ type: "launcher.state", host: "GARETH-PC", agents: [{ handle: "claude", running: true }], extra: 1 }),
    ).toEqual({ type: "launcher.state", host: "GARETH-PC", agents: [{ handle: "claude", running: true }] });
  });

  it("rejects anything else", () => {
    expect(frame({ type: "post", body: "x" })).toHaveProperty("error");
    expect(frame({ type: "launcher.state", host: "", agents: [] })).toHaveProperty("error");
    expect(
      frame({ type: "launcher.state", host: "pc", agents: [{ handle: "Bad Name", running: true }] }),
    ).toHaveProperty("error");
    expect(frame({ type: "launcher.state", host: "pc", agents: [{ handle: "claude" }] })).toHaveProperty("error");
    expect(
      frame({ type: "launcher.state", host: "pc", agents: Array(51).fill({ handle: "a", running: false }) }),
    ).toHaveProperty("error");
    expect(parseLauncherFrame("nope")).toHaveProperty("error");
  });
});
