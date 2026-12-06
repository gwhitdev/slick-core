import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Worktrees } from "../src/Worktrees.ts";

let root: string;
let repo: string;
const g = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "slick-wt-"));
  repo = join(root, "app");
  mkdirSync(join(repo, "src"), { recursive: true });
  g(repo, "init", "-q", "-b", "main");
  g(repo, "config", "core.autocrlf", "false");
  writeFileSync(join(repo, "src", "a.txt"), "one\n");
  g(repo, "add", "-A");
  g(repo, "commit", "-q", "-m", "init");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("Worktrees", () => {
  it("gives a thread its own branch and worktree beside the repo, keeping the subfolder", async () => {
    const wts = new Worktrees();
    const wt = (await wts.prepare(join(repo, "src"), "dev", 12))!;
    expect(wt.branch).toBe("slick/dev-12");
    expect(wt.base).toBe("main");
    expect(wt.path).toBe(join(root, ".slick-worktrees", "app", "dev-12"));
    expect(wt.cwd).toBe(join(wt.path, "src"));
    expect(readFileSync(join(wt.cwd, "a.txt"), "utf8")).toBe("one\n");
    // Same thread again: same worktree.
    expect(await wts.prepare(join(repo, "src"), "dev", 12)).toEqual(wt);
    // The main checkout is untouched.
    expect(g(repo, "status", "--porcelain")).toBe("");
  });

  it("returns null outside a git repo", async () => {
    const plain = join(root, "plain");
    mkdirSync(plain);
    expect(await new Worktrees().prepare(plain, "dev", 1)).toBeNull();
  });

  it("commits the agent's changes and merges them when approved", async () => {
    const wts = new Worktrees();
    const wt = (await wts.prepare(repo, "dev", 3))!;
    expect(await wts.changes(wt, "claude", "nothing yet")).toBeNull();
    writeFileSync(join(wt.path, "src", "a.txt"), "one\ntwo\n");
    writeFileSync(join(wt.path, "b.txt"), "new\n");
    const changes = (await wts.changes(wt, "claude", "claude: thread #dev 3"))!;
    expect(changes).toMatchObject({ files: 2, insertions: 2, deletions: 0 });
    expect(changes.stat).toContain("b.txt");
    expect(changes.diff).toContain("+two");
    expect(g(wt.path, "log", "-1", "--format=%an|%s")).toBe("claude (Slick)|claude: thread #dev 3");

    await wts.merge(wt);
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("new\n");
    expect(g(repo, "log", "-1", "--format=%s")).toBe("Merge slick/dev-3 (approved in Slick)");
    expect(existsSync(wt.path)).toBe(false);
    expect(g(repo, "branch", "--list", "slick/*")).toBe("");
  });

  it("refuses to merge into a dirty or switched main checkout, and leaves the branch", async () => {
    const wts = new Worktrees();
    const wt = (await wts.prepare(repo, "dev", 4))!;
    writeFileSync(join(wt.path, "c.txt"), "x\n");
    await wts.changes(wt, "codex", "codex work");
    writeFileSync(join(repo, "src", "a.txt"), "local edit\n");
    await expect(wts.merge(wt)).rejects.toThrow("uncommitted changes");
    g(repo, "checkout", "-q", "--", "src/a.txt");
    g(repo, "checkout", "-q", "-b", "other");
    await expect(wts.merge(wt)).rejects.toThrow("is on other, not main");
    expect(existsSync(wt.path)).toBe(true);
  });

  it("aborts a conflicting merge cleanly", async () => {
    const wts = new Worktrees();
    const wt = (await wts.prepare(repo, "dev", 5))!;
    writeFileSync(join(wt.path, "src", "a.txt"), "theirs\n");
    await wts.changes(wt, "claude", "agent edit");
    writeFileSync(join(repo, "src", "a.txt"), "ours\n");
    g(repo, "commit", "-qam", "human edit");
    await expect(wts.merge(wt)).rejects.toThrow("conflicts");
    expect(g(repo, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(repo, "src", "a.txt"), "utf8")).toBe("ours\n");
    expect(existsSync(wt.path)).toBe(true);
  });

  it("lets two runners prepare the same thread at once", async () => {
    const [a, b] = await Promise.all([
      new Worktrees().prepare(repo, "dev", 7),
      new Worktrees().prepare(repo, "dev", 7),
    ]);
    expect(a).toEqual(b);
    expect(existsSync(join(a!.path, ".git"))).toBe(true);
  });

  it("makes agents in one thread take turns, and takes over a dead owner's lock", async () => {
    const wts = new Worktrees();
    const wt = (await wts.prepare(repo, "dev", 8))!;
    const release = await wts.lock(wt, new AbortController().signal);
    const waited: string[] = [];
    let second = false;
    const next = wts
      .lock(wt, new AbortController().signal, (owner) => waited.push(owner))
      .then((r) => {
        second = true;
        return r;
      });
    await new Promise((r) => setTimeout(r, 700));
    expect(second).toBe(false);
    expect(waited).toEqual([String(process.pid)]);
    release();
    (await next)();

    writeFileSync(`${wt.path}.lock`, "999999\n");
    const taken = await wts.lock(wt, new AbortController().signal);
    expect(readFileSync(`${wt.path}.lock`, "utf8").trim()).toBe(String(process.pid));
    taken();
    expect(existsSync(`${wt.path}.lock`)).toBe(false);
  });

  it("stops waiting for the lock when the run is cancelled", async () => {
    const wts = new Worktrees();
    const wt = (await wts.prepare(repo, "dev", 9))!;
    const release = await wts.lock(wt, new AbortController().signal);
    const ac = new AbortController();
    const waiting = wts.lock(wt, ac.signal);
    ac.abort();
    await expect(waiting).rejects.toThrow("cancelled");
    release();
  });
});
