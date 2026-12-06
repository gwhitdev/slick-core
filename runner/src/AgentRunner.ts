import { isAbsolute, relative, resolve } from "node:path";
import type {
  AgentConfig,
  ApprovalDto,
  ClientFrame,
  ContextFrame,
  MessageDto,
  RunReport,
  RunStatus,
  ServerFrame,
} from "@slick/shared";
import { approvalCard } from "./approvals.ts";
import { assembleContext, type ContextPolicy } from "./context.ts";
import { isUsageLimit, type LoopPolicy, loopGuard, RateLimiter } from "./guards.ts";
import { handoffTarget } from "./handoff.ts";
import type { ApprovalDecision, ApprovalRequest, Harness } from "./harness/Harness.ts";
import { triggerFor } from "./mentions.ts";
import { type Job, RunQueue, type Trigger } from "./RunQueue.ts";
import { type SessionStore, sessionKey } from "./SessionStore.ts";
import type { Worktree, WorktreeChanges, Worktrees } from "./Worktrees.ts";

/** The part of ChannelConnection the runner needs. */
export interface RunnerConnection extends EventTarget {
  readonly channel: string;
  readonly member: { id: string; handle: string } | null;
  send(frame: ClientFrame | string): void;
}

export interface AgentRunnerOptions {
  agent: string;
  harness: Harness;
  cwd: string;
  sessions: SessionStore;
  newId?: () => string;
  log?: (line: string) => void;
  contextPolicy?: Partial<ContextPolicy>;
  /** How long to wait for thread context before running with the request alone. */
  contextTimeoutMs?: number;
  /** How long an approval card waits for a human before it is withdrawn and denied. */
  approvalTimeoutMs?: number;
  loop?: Partial<LoopPolicy>;
  /** New runs allowed per agent per hour (mentions folded into a run don't count). */
  maxRunsPerHour?: number;
  /** How long to stop after the provider reports a usage or rate limit. */
  usageCooldownMs?: number;
  now?: () => number;
  /** Per-thread git worktrees with a merge card at the end (APP-55). Off when absent. */
  worktrees?: (Pick<Worktrees, "prepare" | "changes" | "merge"> & Partial<Pick<Worktrees, "lock">>) | null;
}

/** Thrown inside a run to end it as cancelled with a reason, not as a failure. */
class Blocked extends Error {}

/**
 * One agent's runner: watches its channels for mentions, runs them one at a
 * time through the harness, reports each run's state to the channel and posts
 * the final reply in the thread.
 */
export class AgentRunner {
  readonly #opts: Required<AgentRunnerOptions>;
  readonly #queue: RunQueue;
  readonly #connections = new Map<string, RunnerConnection>();
  /** Seqs already turned into triggers, per channel (resume can repeat). */
  readonly #seen = new Map<string, Set<number>>();
  /** `channel#root` threads this agent has posted in. */
  readonly #participating = new Set<string>();
  /** Member kinds learnt from thread context. */
  readonly #kinds = new Map<string, "human" | "agent">();
  /** Member handles learnt from thread context, for spotting handoffs. */
  readonly #handles = new Map<string, string>();
  /** Notices already posted, so a guard speaks once per situation. */
  readonly #noticed = new Set<string>();
  readonly #rate: RateLimiter;
  #paused = false;
  /** This agent's settings from Slick (cwd, model, budgets, pause). */
  #config: AgentConfig = {};
  #coolUntil = 0;

  constructor(opts: AgentRunnerOptions) {
    this.#opts = {
      newId: () => `r_${crypto.randomUUID()}`,
      log: () => {},
      contextPolicy: {},
      contextTimeoutMs: 10_000,
      approvalTimeoutMs: 30 * 60_000,
      loop: {},
      maxRunsPerHour: 30,
      usageCooldownMs: 15 * 60_000,
      now: Date.now,
      worktrees: null,
      ...opts,
    };
    this.#rate = new RateLimiter(this.#opts.maxRunsPerHour, 60 * 60_000, this.#opts.now);
    this.#queue = new RunQueue({
      newId: this.#opts.newId,
      execute: (job, signal) => this.#execute(job, signal),
      steer: (job, trigger) => this.#opts.harness.steer?.(job.id, trigger.body) ?? false,
      onQueued: (job) => this.#report(job, "queued"),
      onSettled: (job, err) => {
        if (!err) return;
        if (err instanceof Blocked) {
          this.#report(job, "cancelled", { detail: err.message });
          this.#opts.log(`[run ${job.id}] blocked: ${err.message}`);
          return;
        }
        const cancelled = err.message === "cancelled";
        this.#report(job, cancelled ? "cancelled" : "failed", {
          error: cancelled ? null : err.message,
          ...(cancelled && (this.#paused || this.#config.paused) ? { detail: "agents paused" } : {}),
        });
        this.#opts.log(`[run ${job.id}] ${cancelled ? "cancelled" : `failed: ${err.message}`}`);
        if (!cancelled && isUsageLimit(err.message)) {
          this.#coolUntil = this.#opts.now() + this.#opts.usageCooldownMs;
          const minutes = Math.round(this.#opts.usageCooldownMs / 60_000);
          this.#notice(
            job.channel,
            job.threadRootSeq,
            `usage:${this.#coolUntil}`,
            `Hit a usage limit, so I'm stopping for ${minutes} min.`,
          );
        }
      },
    });
  }

  attach(conn: RunnerConnection): void {
    this.#connections.set(conn.channel, conn);
    conn.addEventListener("message.created", (e) => {
      this.#consider(conn, ((e as CustomEvent).detail as Extract<ServerFrame, { type: "message.created" }>).message);
    });
    conn.addEventListener("backlog", (e) => {
      const frame = (e as CustomEvent).detail as Extract<ServerFrame, { type: "backlog" }>;
      for (const m of frame.messages) this.#consider(conn, m);
    });
    conn.addEventListener("ready", () => {
      // Anything Slick thinks we're running here that we aren't, we lost (crash or restart).
      const keep = this.#queue
        .jobs()
        .filter((j) => j.channel === conn.channel)
        .map((j) => j.id);
      conn.send({ type: "runs.reconcile", keep });
    });
    conn.addEventListener("run.cancel", (e) => {
      const { runId, agentId } = (e as CustomEvent).detail as Extract<ServerFrame, { type: "run.cancel" }>;
      if (agentId !== conn.member?.id) return;
      if (this.#queue.cancel(runId)) this.#opts.log(`[run ${runId}] stopped from Slick`);
    });
    conn.addEventListener("agent.config", (e) => {
      const { agentId, config } = (e as CustomEvent).detail as Extract<ServerFrame, { type: "agent.config" }>;
      if (agentId !== conn.member?.id) return;
      const wasPaused = this.#config.paused === true;
      this.#config = config;
      this.#opts.log(`[config] ${JSON.stringify(config)}`);
      if (config.paused && !wasPaused) {
        this.#opts.log("[config] this agent is paused: cancelling work");
        this.cancelAll();
      }
    });
    conn.addEventListener("control", (e) => {
      const { paused } = (e as CustomEvent).detail as Extract<ServerFrame, { type: "control" }>;
      if (paused === this.#paused) return;
      this.#paused = paused;
      this.#opts.log(paused ? "[control] agents paused: cancelling work" : "[control] agents resumed");
      if (paused) this.cancelAll();
    });
  }

  cancel(runId: string): boolean {
    return this.#queue.cancel(runId);
  }

  /** Drops queued runs and cancels the active one (shutdown). */
  cancelAll(): void {
    for (const id of this.#queue.jobIds()) this.#queue.cancel(id);
  }

  idle(): Promise<void> {
    return this.#queue.idle();
  }

  #consider(conn: RunnerConnection, message: MessageDto): void {
    const self = conn.member;
    if (!self) return;
    const seen = this.#seen.get(conn.channel) ?? new Set<number>();
    this.#seen.set(conn.channel, seen);
    if (seen.has(message.seq)) return;
    seen.add(message.seq);
    if (seen.size > 1000) seen.delete(seen.values().next().value!);
    const thread = `${conn.channel}#${message.threadRootSeq ?? message.seq}`;
    if (message.authorId === self.id) {
      if (message.threadRootSeq !== null) this.#participating.add(thread);
      return;
    }
    const trigger = triggerFor(message, self) ?? this.#followUp(message, thread);
    if (!trigger) return;
    if (this.#paused || this.#config.paused) {
      this.#opts.log(`[control] paused: ignoring #${trigger.channel} seq ${trigger.seq}`);
      return;
    }
    const now = this.#opts.now();
    if (now < this.#coolUntil) {
      const minutes = Math.ceil((this.#coolUntil - now) / 60_000);
      this.#notice(
        trigger.channel,
        trigger.threadRootSeq,
        `usage:${this.#coolUntil}`,
        `I hit a usage limit; back in about ${minutes} min.`,
      );
      return;
    }
    if (!this.#queue.hasJobFor(trigger) && !this.#rate.take()) {
      const hour = Math.floor(now / 3_600_000);
      this.#notice(
        trigger.channel,
        trigger.threadRootSeq,
        `rate:${hour}`,
        `I've reached my limit of ${this.#opts.maxRunsPerHour} runs an hour, so I'm skipping this. Try again later.`,
      );
      return;
    }
    const { job, coalesced } = this.#queue.enqueue(trigger);
    this.#opts.log(`[run ${job.id}] #${trigger.channel} seq ${trigger.seq}${coalesced ? ` (${coalesced})` : ""}`);
  }

  /** A person's reply, with no mentions, in a thread this agent is part of. */
  #followUp(message: MessageDto, thread: string): Trigger | null {
    if (message.threadRootSeq === null || message.mentions.length > 0) return null;
    if (!this.#participating.has(thread) || this.#kinds.get(message.authorId) !== "human") return null;
    return {
      channel: message.channel,
      seq: message.seq,
      threadRootSeq: message.threadRootSeq,
      authorId: message.authorId,
      body: message.body,
    };
  }

  /** Posts a short note in the thread, once per key. */
  #notice(channel: string, threadRootSeq: number, key: string, text: string): void {
    const k = `${channel}#${threadRootSeq}|${key}`;
    if (this.#noticed.has(k)) return;
    this.#noticed.add(k);
    if (this.#noticed.size > 500) this.#noticed.delete(this.#noticed.values().next().value!);
    this.#connections.get(channel)?.send({ type: "post", body: `⏸️ ${text}`, threadRootSeq });
  }

  /** The agent's cwd from its settings, if it is inside the runner's own folder; else the runner's folder. */
  #cwd(): string {
    const root = resolve(this.#opts.cwd);
    if (!this.#config.cwd) return this.#opts.cwd;
    const wanted = resolve(root, this.#config.cwd);
    const rel = relative(root, wanted);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return wanted;
    this.#opts.log(`[config] ignoring cwd ${this.#config.cwd}: outside ${root}`);
    return this.#opts.cwd;
  }

  async #execute(job: Job, signal: AbortSignal): Promise<void> {
    const { worktrees } = this.#opts;
    let wt: Worktree | null = null;
    if (worktrees) {
      try {
        wt = await worktrees.prepare(this.#cwd(), job.channel, job.threadRootSeq);
      } catch (err) {
        throw new Error(`couldn't set up a worktree: ${(err as Error).message}`);
      }
    }
    // Agents in one thread share its worktree, so they take turns (APP-56).
    const release =
      wt && worktrees?.lock
        ? await worktrees.lock(wt, signal, () =>
            this.#report(job, "running", { detail: "waiting for another agent to finish in this thread's worktree" }),
          )
        : null;
    try {
      await this.#work(job, signal, wt);
    } finally {
      release?.();
    }
  }

  async #work(job: Job, signal: AbortSignal, wt: Worktree | null): Promise<void> {
    const { harness, sessions, agent, worktrees } = this.#opts;
    const cwd = wt?.cwd ?? this.#cwd();
    const c = this.#config;
    const settings = {
      ...(c.model ? { model: c.model } : {}),
      ...(c.maxTurns ? { maxTurns: c.maxTurns } : {}),
      ...(c.maxBudgetUsd ? { maxBudgetUsd: c.maxBudgetUsd } : {}),
      ...(c.timeoutMin ? { timeoutMs: c.timeoutMin * 60_000 } : {}),
    };
    const key = sessionKey({ agent, channel: job.channel, threadRootSeq: job.threadRootSeq, cwd });
    this.#report(job, "running");
    const conn = this.#connections.get(job.channel);
    const context = conn ? await this.#fetchContext(conn, job.threadRootSeq) : null;
    if (signal.aborted) throw new Error("cancelled");
    for (const m of context?.members ?? []) {
      this.#kinds.set(m.id, m.kind);
      this.#handles.set(m.id, m.handle);
    }
    const verdict = loopGuard(context, job.triggers, { maxAgentTurns: 4, ...this.#opts.loop }, this.#kinds);
    if (!verdict.ok) {
      const lastHuman = [...(context?.thread ?? [])].reverse().find((m) => this.#kinds.get(m.authorId) === "human");
      this.#notice(
        job.channel,
        job.threadRootSeq,
        `loop:${lastHuman?.seq ?? 0}`,
        `Not replying: ${verdict.reason}. A person can reply in this thread to let agents carry on.`,
      );
      throw new Blocked(verdict.reason);
    }
    const prompt = assembleContext({
      self: conn?.member ?? { id: "", handle: agent },
      channel: job.channel,
      context,
      triggers: job.triggers,
      policy: this.#opts.contextPolicy,
    });
    let result: Awaited<ReturnType<Harness["run"]>>;
    try {
      result = await harness.run({
        runId: job.id,
        prompt,
        sessionId: sessions.get(key),
        cwd,
        settings,
        signal,
        onProgress: (detail) => this.#report(job, "running", { detail }),
        approve: (request) => this.#approve(job, request),
      });
    } catch (err) {
      throw signal.aborted ? new Error("cancelled") : err;
    }
    if (signal.aborted) throw new Error("cancelled");
    if (result.sessionId) sessions.set(key, result.sessionId);
    this.#participating.add(`${job.channel}#${job.threadRootSeq}`);
    const say = (body: string) =>
      this.#connections.get(job.channel)?.send({ type: "post", body, threadRootSeq: job.threadRootSeq });
    // Commit before replying, so an agent this reply hands off to starts from this run's work.
    let changes: WorktreeChanges | null = null;
    if (wt && worktrees) {
      try {
        changes = await worktrees.changes(wt, agent, `${agent}: #${job.channel} thread ${job.threadRootSeq}`);
      } catch (err) {
        say(`⚠️ Couldn't commit my changes: ${(err as Error).message}. They're in \`${wt.path}\`.`);
      }
    }
    if (result.reply?.trim()) say(result.reply);
    const agents = [...this.#kinds].filter(([, kind]) => kind === "agent").map(([id]) => this.#handles.get(id) ?? "");
    const handoff = result.reply ? handoffTarget(result.reply, agents, conn?.member?.handle ?? agent) : null;
    if (handoff) {
      this.#opts.log(`[run ${job.id}] handed off to @${handoff}`);
    } else if (wt && worktrees && changes) {
      // The last agent in a chain offers the whole thread's branch for merging (APP-55, APP-56).
      await this.#offerMerge(job, wt, worktrees, changes, signal, say);
    }
    this.#report(job, "succeeded", { sessionId: result.sessionId, costUsd: result.costUsd ?? null });
  }

  /** Asks a person to merge the thread's branch, then merges it (APP-55). */
  async #offerMerge(
    job: Job,
    wt: Worktree,
    worktrees: NonNullable<AgentRunnerOptions["worktrees"]>,
    changes: WorktreeChanges,
    signal: AbortSignal,
    say: (body: string) => void,
  ): Promise<void> {
    const decision = await this.#approve(job, {
      runId: job.id,
      tool: "GitMerge",
      input: { branch: wt.branch, base: wt.base, ...changes },
      signal,
    });
    if (signal.aborted) throw new Error("cancelled");
    if (!decision.allow) {
      say(`Left my changes on branch \`${wt.branch}\` (worktree \`${wt.path}\`), not merged.`);
      return;
    }
    try {
      await worktrees.merge(wt);
      say(
        `✅ Merged \`${wt.branch}\` into \`${wt.base}\`: ${changes.files} file${changes.files === 1 ? "" : "s"}, +${changes.insertions} −${changes.deletions}.`,
      );
    } catch (err) {
      say(`⚠️ Couldn't merge: ${(err as Error).message}. The work is still on branch \`${wt.branch}\`.`);
    }
  }

  /** Puts an Allow/Deny card in the channel and waits for a human (APP-51). */
  #approve(job: Job, request: ApprovalRequest): Promise<ApprovalDecision> {
    const conn = this.#connections.get(job.channel);
    if (!conn) return Promise.resolve({ allow: false, message: "The runner is not connected to the channel." });
    const id = `a_${crypto.randomUUID()}`;
    const { summary, input } = approvalCard(request.tool, request.input);
    this.#report(job, "waiting_approval", { detail: summary });
    return new Promise((resolve) => {
      const finish = (decision: ApprovalDecision, withdraw: boolean) => {
        clearTimeout(timer);
        conn.removeEventListener("approval.updated", onUpdated);
        conn.removeEventListener("approvals", onList);
        request.signal.removeEventListener("abort", onAbort);
        if (withdraw) conn.send({ type: "approval.expire", id });
        else this.#report(job, "running", { detail: decision.allow ? `approved: ${summary}` : `denied: ${summary}` });
        this.#opts.log(`[run ${job.id}] approval ${id} → ${decision.allow ? "allowed" : "denied"}`);
        resolve(decision);
      };
      const settle = (a: ApprovalDto) => {
        if (a.id !== id || a.status === "pending") return;
        if (a.status === "approved") finish({ allow: true }, false);
        else if (a.status === "denied")
          finish({ allow: false, message: a.note ?? "Denied by a human in Slick." }, false);
        else finish({ allow: false, message: "The approval request was withdrawn." }, false);
      };
      const onUpdated = (e: Event) => settle(((e as CustomEvent).detail as { approval: ApprovalDto }).approval);
      const onList = (e: Event) => {
        for (const a of ((e as CustomEvent).detail as { approvals: ApprovalDto[] }).approvals) settle(a);
      };
      const onAbort = () => finish({ allow: false, message: "The run was cancelled." }, true);
      const timer = setTimeout(
        () => finish({ allow: false, message: "No decision in time; the request was withdrawn." }, true),
        this.#opts.approvalTimeoutMs,
      );
      conn.addEventListener("approval.updated", onUpdated);
      conn.addEventListener("approvals", onList);
      request.signal.addEventListener("abort", onAbort);
      conn.send({ type: "approval.request", approval: { id, runId: job.id, tool: request.tool, summary, input } });
    });
  }

  #fetchContext(conn: RunnerConnection, threadRootSeq: number): Promise<ContextFrame | null> {
    return new Promise((resolve) => {
      const done = (value: ContextFrame | null) => {
        clearTimeout(timer);
        conn.removeEventListener("context", on);
        resolve(value);
      };
      const on = (e: Event) => {
        const frame = (e as CustomEvent).detail as ContextFrame;
        if (frame.threadRootSeq === threadRootSeq) done(frame);
      };
      const timer = setTimeout(() => {
        this.#opts.log(`[context] #${conn.channel} thread ${threadRootSeq}: timed out, using the request alone`);
        done(null);
      }, this.#opts.contextTimeoutMs);
      conn.addEventListener("context", on);
      conn.send({ type: "context", threadRootSeq });
    });
  }

  #report(job: Job, status: RunStatus, extra: Partial<RunReport> = {}): void {
    const run: RunReport = {
      id: job.id,
      status,
      triggerSeq: job.triggers[0]!.seq,
      threadRootSeq: job.threadRootSeq,
      harness: this.#opts.harness.name,
      ...extra,
    };
    this.#connections.get(job.channel)?.send({ type: "run", run });
  }
}
