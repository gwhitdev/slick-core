import { execFile } from "node:child_process";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

/** One thread's worktree: its own branch, checked out beside the repo (APP-55). */
export interface Worktree {
  repo: string;
  path: string;
  branch: string;
  base: string;
  /** Where the agent works: the same subfolder of the worktree as the runner's cwd is of the repo. */
  cwd: string;
}

export interface WorktreeChanges {
  files: number;
  insertions: number;
  deletions: number;
  /** `git diff --stat` against the base. */
  stat: string;
  diff: string;
}

export interface WorktreesOptions {
  log?: (line: string) => void;
  /** Waits between retries when Windows still holds a file in the worktree. */
  retryDelaysMs?: number[];
}

export type GitResult = { stdout: string; stderr: string; code: number };

function git(args: string[], cwd: string): Promise<GitResult> {
  return new Promise((done) => {
    execFile(
      "git",
      ["-c", "core.longpaths=true", ...args],
      { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        done({ stdout: String(stdout), stderr: String(stderr), code });
      },
    );
  });
}

async function ok(args: string[], cwd: string): Promise<string> {
  const r = await git(args, cwd);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout).trim().split("\n")[0]}`);
  return r.stdout.trim();
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "-");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Gives each Slick thread its own git worktree, shared by the agents working in it (APP-56), and merges it back when a person approves. */
export class Worktrees {
  readonly #log: (line: string) => void;
  readonly #retry: number[];

  constructor(opts: WorktreesOptions = {}) {
    this.#log = opts.log ?? (() => {});
    this.#retry = opts.retryDelaysMs ?? [250, 1000, 3000];
  }

  /** The thread's worktree, created on first use. Null when cwd isn't in a git repo on a branch. */
  async prepare(cwd: string, channel: string, threadRootSeq: number): Promise<Worktree | null> {
    const top = await git(["rev-parse", "--show-toplevel"], cwd);
    if (top.code !== 0) return null;
    const repo = resolve(top.stdout.trim());
    const head = await git(["symbolic-ref", "--short", "HEAD"], repo);
    if (head.code !== 0) {
      this.#log(`[worktree] ${repo} is not on a branch; working in place`);
      return null;
    }
    const base = head.stdout.trim();
    const name = `${safe(channel)}-${threadRootSeq}`;
    const branch = `slick/${safe(channel)}-${threadRootSeq}`;
    const path = join(dirname(repo), ".slick-worktrees", basename(repo), name);
    const sub = relative(repo, resolve(cwd));
    const wt: Worktree = { repo, path, branch, base, cwd: sub ? join(path, sub) : path };

    if (existsSync(join(path, ".git"))) return wt;
    const exists = (await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repo)).code === 0;
    const added = await git(["worktree", "add", ...(exists ? [path, branch] : ["-b", branch, path, base])], repo);
    if (added.code !== 0) {
      // Another agent's runner may have created it at the same moment (APP-56): use theirs.
      for (const delay of [100, 400, 1500]) {
        await sleep(delay);
        if (existsSync(join(path, ".git"))) return wt;
      }
      throw new Error(`git worktree failed: ${(added.stderr || added.stdout).trim().split("\n").slice(-1)[0]}`);
    }
    await ok(["config", "core.longpaths", "true"], path);
    this.#log(`[worktree] ${branch} at ${path}`);
    return wt;
  }

  /**
   * Waits until no other runner is working in this worktree, then holds it until
   * the returned release is called (APP-56). The lock file holds the owner's pid,
   * and a lock whose process has gone is taken over.
   */
  async lock(wt: Worktree, signal: AbortSignal, onWait: (owner: string) => void = () => {}): Promise<() => void> {
    const file = `${wt.path}.lock`;
    let told = false;
    for (;;) {
      if (signal.aborted) throw new Error("cancelled");
      try {
        writeFileSync(file, `${process.pid}\n`, { flag: "wx" });
        return () => {
          try {
            if (readFileSync(file, "utf8").trim() === String(process.pid)) unlinkSync(file);
          } catch {
            // Already gone.
          }
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      let owner = "";
      try {
        owner = readFileSync(file, "utf8").trim();
      } catch {
        continue; // Released between our attempts.
      }
      if (!alive(Number(owner))) {
        this.#log(`[worktree] taking over ${file} from gone process ${owner}`);
        try {
          unlinkSync(file);
        } catch {
          // Someone else took it over first.
        }
        continue;
      }
      if (!told) {
        told = true;
        onWait(owner);
      }
      await sleep(500);
    }
  }

  /** Commits whatever the agent left uncommitted, then compares the branch with its base. Null if nothing changed. */
  async changes(wt: Worktree, agent: string, message: string): Promise<WorktreeChanges | null> {
    await ok(["add", "-A"], wt.path);
    if ((await git(["diff", "--cached", "--quiet"], wt.path)).code !== 0) {
      await ok(
        [
          "-c",
          `user.name=${agent} (Slick)`,
          "-c",
          `user.email=${safe(agent)}@agents.slick`,
          "commit",
          "-q",
          "-m",
          message,
        ],
        wt.path,
      );
    }
    const range = `${wt.base}...${wt.branch}`;
    const numstat = await ok(["diff", "--numstat", range], wt.repo);
    if (!numstat) return null;
    let insertions = 0;
    let deletions = 0;
    const lines = numstat.split("\n");
    for (const line of lines) {
      const [add, del] = line.split("\t");
      insertions += Number(add) || 0;
      deletions += Number(del) || 0;
    }
    return {
      files: lines.length,
      insertions,
      deletions,
      stat: await ok(["diff", "--stat", range], wt.repo),
      diff: await ok(["diff", range], wt.repo),
    };
  }

  /** Merges the branch into its base in the main checkout, then removes the worktree and branch. */
  async merge(wt: Worktree): Promise<void> {
    const head = await git(["symbolic-ref", "--short", "HEAD"], wt.repo);
    if (head.stdout.trim() !== wt.base) {
      throw new Error(`the main checkout is on ${head.stdout.trim() || "a detached HEAD"}, not ${wt.base}`);
    }
    if (await ok(["status", "--porcelain", "--untracked-files=no"], wt.repo)) {
      throw new Error(`the main checkout has uncommitted changes`);
    }
    const merged = await git(
      ["merge", "--no-ff", "--no-edit", "-m", `Merge ${wt.branch} (approved in Slick)`, wt.branch],
      wt.repo,
    );
    if (merged.code !== 0) {
      await git(["merge", "--abort"], wt.repo);
      throw new Error(`the merge had conflicts: ${(merged.stdout || merged.stderr).trim().split("\n").slice(-1)[0]}`);
    }
    await this.remove(wt);
  }

  /** Removes the worktree and its branch, retrying while Windows holds files open. */
  async remove(wt: Worktree): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      const r = await git(["worktree", "remove", "--force", wt.path], wt.repo);
      if (r.code === 0 || !existsSync(wt.path)) break;
      const delay = this.#retry[attempt];
      if (delay === undefined) throw new Error(`couldn't remove ${wt.path}: ${r.stderr.trim()}`);
      this.#log(`[worktree] ${wt.path} is busy; retrying in ${delay} ms`);
      await sleep(delay);
    }
    await git(["worktree", "prune"], wt.repo);
    await git(["branch", "-D", wt.branch], wt.repo);
  }
}
