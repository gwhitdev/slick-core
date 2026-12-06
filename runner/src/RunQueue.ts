/** A message that asked an agent to do something. */
export interface Trigger {
  channel: string;
  seq: number;
  /** The thread the agent answers in (the message's own seq for a top-level mention). */
  threadRootSeq: number;
  authorId: string;
  body: string;
}

/** One run of the agent. Later mentions in the same thread fold into it. */
export interface Job {
  id: string;
  /** `channel#threadRootSeq`. */
  key: string;
  channel: string;
  threadRootSeq: number;
  triggers: Trigger[];
}

export interface RunQueueOptions {
  execute(job: Job, signal: AbortSignal): Promise<void>;
  newId(): string;
  /** Hands a mid-run mention to the active job; return false if the harness can't take it. */
  steer?(job: Job, trigger: Trigger): boolean;
  onQueued?(job: Job): void;
  /** Called once per job when it ends, is cancelled, or fails (err set). */
  onSettled?(job: Job, err?: Error): void;
}

export type EnqueueResult = { job: Job; coalesced: false | "queued" | "steered" };

/** One agent's runs: strictly one at a time, in arrival order. */
export class RunQueue {
  readonly #opts: RunQueueOptions;
  readonly #pending: Job[] = [];
  #active: { job: Job; abort: AbortController } | null = null;
  #idle: Array<() => void> = [];

  constructor(opts: RunQueueOptions) {
    this.#opts = opts;
  }

  /** Jobs running or waiting. */
  get size(): number {
    return this.#pending.length + (this.#active ? 1 : 0);
  }

  /** Jobs running or waiting, active first. */
  jobs(): Job[] {
    return [...(this.#active ? [this.#active.job] : []), ...this.#pending];
  }

  /** Whether a mention in this thread would fold into a job already running or waiting. */
  hasJobFor(trigger: Trigger): boolean {
    const key = `${trigger.channel}#${trigger.threadRootSeq}`;
    return this.#active?.job.key === key || this.#pending.some((j) => j.key === key);
  }

  /** Queued job ids, newest first, then the active one (so cancelling all never starts another). */
  jobIds(): string[] {
    return [...this.#pending.map((j) => j.id).reverse(), ...(this.#active ? [this.#active.job.id] : [])];
  }

  get active(): Job | null {
    return this.#active?.job ?? null;
  }

  enqueue(trigger: Trigger): EnqueueResult {
    const key = `${trigger.channel}#${trigger.threadRootSeq}`;
    const active = this.#active?.job;
    if (active?.key === key && this.#opts.steer?.(active, trigger)) {
      active.triggers.push(trigger);
      return { job: active, coalesced: "steered" };
    }
    const queued = this.#pending.find((j) => j.key === key);
    if (queued) {
      queued.triggers.push(trigger);
      return { job: queued, coalesced: "queued" };
    }
    const job: Job = {
      id: this.#opts.newId(),
      key,
      channel: trigger.channel,
      threadRootSeq: trigger.threadRootSeq,
      triggers: [trigger],
    };
    this.#pending.push(job);
    this.#opts.onQueued?.(job);
    queueMicrotask(() => this.#pump());
    return { job, coalesced: false };
  }

  /** Aborts the active job or drops a queued one. False if there's no such job. */
  cancel(jobId: string): boolean {
    if (this.#active?.job.id === jobId) {
      this.#active.abort.abort(new Error("cancelled"));
      return true;
    }
    const i = this.#pending.findIndex((j) => j.id === jobId);
    if (i < 0) return false;
    const [job] = this.#pending.splice(i, 1);
    this.#opts.onSettled?.(job!, new Error("cancelled"));
    this.#checkIdle();
    return true;
  }

  /** Resolves once nothing is running or waiting. */
  idle(): Promise<void> {
    if (this.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.#idle.push(resolve));
  }

  async #pump(): Promise<void> {
    if (this.#active) return;
    const job = this.#pending.shift();
    if (!job) return this.#checkIdle();
    const abort = new AbortController();
    this.#active = { job, abort };
    let failure: Error | undefined;
    try {
      await this.#opts.execute(job, abort.signal);
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err));
    }
    this.#active = null;
    try {
      this.#opts.onSettled?.(job, failure);
    } finally {
      void this.#pump();
    }
  }

  #checkIdle(): void {
    if (this.size === 0) for (const resolve of this.#idle.splice(0)) resolve();
  }
}
