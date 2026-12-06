/** What a harness (Claude Agent SDK, Codex app-server, …) is asked to do for one run. */
export interface HarnessRequest {
  runId: string;
  /** Assembled context and instructions. Passed in-process or over stdin, never argv. */
  prompt: string;
  /** Session to resume, or null to start one. */
  sessionId: string | null;
  cwd: string;
  /** Aborted on cancel; the harness must stop (and kill its process tree). */
  signal: AbortSignal;
  /** Short status lines shown in the channel while the run works. */
  onProgress(detail: string): void;
  /** Per-agent overrides from the agent's settings in Slick (APP-53). */
  settings?: HarnessSettings;
  /** Asks a human to allow a tool call (approval cards, APP-51). Without it, such calls are denied. */
  approve?(request: ApprovalRequest): Promise<ApprovalDecision>;
}

export interface HarnessSettings {
  model?: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  timeoutMs?: number;
}

export interface ApprovalRequest {
  runId: string;
  tool: string;
  input: Record<string, unknown>;
  signal: AbortSignal;
}

export interface ApprovalDecision {
  allow: boolean;
  /** Shown to the agent when denied. */
  message?: string;
}

export interface HarnessResult {
  sessionId: string | null;
  /** Final reply the runner posts in the thread, or null for none. */
  reply: string | null;
  costUsd?: number | null;
}

export interface Harness {
  /** Short id stored on the run, e.g. "claude". */
  readonly name: string;
  run(request: HarnessRequest): Promise<HarnessResult>;
  /** Feeds a mid-run message into the active run; false if it can't. */
  steer?(runId: string, text: string): boolean;
}

/** Replies with the prompt. For trying the runner end to end without a model. */
export class EchoHarness implements Harness {
  readonly name = "echo";

  async run(request: HarnessRequest): Promise<HarnessResult> {
    request.onProgress("echoing");
    return { sessionId: request.sessionId ?? `echo-${request.runId}`, reply: `Echo: ${request.prompt}` };
  }
}
