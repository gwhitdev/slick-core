import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionStore, sessionKey } from "../src/SessionStore.ts";

const dirs: string[] = [];
const tempFile = () => {
  const dir = mkdtempSync(join(tmpdir(), "slick-sessions-"));
  dirs.push(dir);
  return join(dir, "nested", "sessions.json");
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("sessionKey", () => {
  it("keys by agent, channel thread and working folder", () => {
    expect(sessionKey({ agent: "claude", channel: "dev", threadRootSeq: 4, cwd: "C:codeapp" })).toBe(
      "claude|dev#4|C:codeapp",
    );
  });
});

describe("SessionStore", () => {
  it("remembers sessions across restarts", () => {
    const file = tempFile();
    const a = new SessionStore(file);
    expect(a.get("k")).toBeNull();
    a.set("k", "sess-1");
    expect(a.get("k")).toBe("sess-1");
    expect(new SessionStore(file).get("k")).toBe("sess-1");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ k: { sessionId: "sess-1" } });
  });

  it("starts empty when the file is missing or corrupt", () => {
    const file = tempFile();
    new SessionStore(file).set("k", "x");
    rmSync(file);
    expect(new SessionStore(file).get("k")).toBeNull();
  });
});
