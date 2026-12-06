import { describe, expect, it } from "vitest";
import { handoffTarget } from "../src/handoff.ts";

describe("handoffTarget", () => {
  const agents = ["claude", "codex"];
  it("finds the other agent a reply mentions", () => {
    expect(handoffTarget("Implemented the parser.\n\n@codex please test it", agents, "claude")).toBe("codex");
    expect(handoffTarget("@Codex: over to you", agents, "claude")).toBe("codex");
  });
  it("ignores itself, people, emails and code", () => {
    expect(handoffTarget("Done. Thanks @gareth", agents, "claude")).toBeNull();
    expect(handoffTarget("I (@claude) finished", agents, "claude")).toBeNull();
    expect(handoffTarget("mail me at dev@codex", agents, "claude")).toBeNull();
    expect(handoffTarget("Run `@codex test` later\n```\n@codex\n```", agents, "claude")).toBeNull();
  });
});
