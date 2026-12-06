import { describe, expect, it } from "vitest";
import { type Job, RunQueue, type Trigger } from "../src/RunQueue.ts";

const trig = (seq: number, threadRootSeq = seq, channel = "dev"): Trigger => ({
  channel,
  seq,
  threadRootSeq,
  authorId: "m_me",
  body: `msg ${seq}`,
});

/** A job runner the test finishes by hand. */
function manual() {
  const started: Job[] = [];
  const finishers = new Map<string, (err?: Error) => void>();
  const signals = new Map<string, AbortSignal>();
  const execute = (job: Job, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      started.push(job);
      signals.set(job.id, signal);
      finishers.set(job.id, (err) => (err ? reject(err) : resolve()));
      signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  return { started, finishers, signals, execute };
}

let n = 0;
const newId = () => `r_${++n}`;
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("RunQueue", () => {
  it("runs one job at a time, in order", async () => {
    const m = manual();
    const q = new RunQueue({ execute: m.execute, newId });
    q.enqueue(trig(1));
    q.enqueue(trig(2));
    await tick();
    expect(m.started.map((j) => j.triggers[0]!.seq)).toEqual([1]);
    m.finishers.get(m.started[0]!.id)!();
    await tick();
    expect(m.started.map((j) => j.triggers[0]!.seq)).toEqual([1, 2]);
    m.finishers.get(m.started[1]!.id)!();
    await q.idle();
    expect(q.size).toBe(0);
  });

  it("folds mentions in the same thread into the queued job", async () => {
    const m = manual();
    const q = new RunQueue({ execute: m.execute, newId });
    q.enqueue(trig(1));
    const a = q.enqueue(trig(5, 4));
    const b = q.enqueue(trig(6, 4));
    expect(b).toEqual({ job: a.job, coalesced: "queued" });
    expect(a.job.triggers.map((t) => t.seq)).toEqual([5, 6]);
    expect(q.size).toBe(2);
  });

  it("steers the active job when the harness accepts it, otherwise queues a follow-up", async () => {
    const m = manual();
    const steered: number[] = [];
    let accept = true;
    const q = new RunQueue({
      execute: m.execute,
      newId,
      steer: (_job, t) => {
        if (accept) steered.push(t.seq);
        return accept;
      },
    });
    const first = q.enqueue(trig(3));
    await tick();
    expect(q.enqueue(trig(4, 3))).toEqual({ job: first.job, coalesced: "steered" });
    expect(steered).toEqual([4]);
    expect(first.job.triggers.map((t) => t.seq)).toEqual([3, 4]);
    accept = false;
    const follow = q.enqueue(trig(7, 3));
    expect(follow.coalesced).toBe(false);
    expect(follow.job).not.toBe(first.job);
  });

  it("keeps different channels' threads apart", () => {
    const q = new RunQueue({ execute: manual().execute, newId });
    q.enqueue(trig(1));
    const a = q.enqueue(trig(2, 2, "dev"));
    const b = q.enqueue(trig(2, 2, "ops"));
    expect(a.job).not.toBe(b.job);
  });

  it("tells the caller about new jobs and finished ones, and survives failures", async () => {
    const events: string[] = [];
    const q = new RunQueue({
      execute: async (job) => {
        if (job.triggers[0]!.seq === 1) throw new Error("boom");
      },
      newId,
      onQueued: (job) => events.push(`queued ${job.triggers[0]!.seq}`),
      onSettled: (job, err) => events.push(`settled ${job.triggers[0]!.seq} ${err ? "failed" : "ok"}`),
    });
    q.enqueue(trig(1));
    q.enqueue(trig(2));
    await q.idle();
    expect(events).toEqual(["queued 1", "queued 2", "settled 1 failed", "settled 2 ok"]);
  });

  it("cancels the active job through its abort signal, and drops queued ones", async () => {
    const m = manual();
    const settled: Array<[string, string | undefined]> = [];
    const q = new RunQueue({
      execute: m.execute,
      newId,
      onSettled: (job, err) => settled.push([job.id, err?.message]),
    });
    const a = q.enqueue(trig(1));
    const b = q.enqueue(trig(2));
    await tick();
    expect(q.cancel(b.job.id)).toBe(true);
    expect(q.cancel(a.job.id)).toBe(true);
    expect(m.signals.get(a.job.id)!.aborted).toBe(true);
    await q.idle();
    expect(m.started).toHaveLength(1);
    expect(settled.map(([id]) => id).sort()).toEqual([a.job.id, b.job.id].sort());
    expect(q.cancel("r_nope")).toBe(false);
  });
});
