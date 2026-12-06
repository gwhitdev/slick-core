import { describe, expect, it } from "vitest";
import { handleFromEmail } from "../../src/domain/member/Handle";

describe("handleFromEmail", () => {
  const none = () => false;

  it("uses the lower-cased local part", () => {
    expect(handleFromEmail("Gareth@example.com", none)).toBe("gareth");
  });

  it("replaces characters a handle can't hold", () => {
    expect(handleFromEmail("j.doe+slick@example.com", none)).toBe("j-doe-slick");
  });

  it("starts with a letter or digit and fits 40 characters", () => {
    expect(handleFromEmail("__x@example.com", none)).toBe("x");
    expect(handleFromEmail(`${"a".repeat(60)}@example.com`, none)).toHaveLength(40);
  });

  it("falls back to 'user' when nothing usable is left", () => {
    expect(handleFromEmail("...@example.com", none)).toBe("user");
  });

  it("adds a number when the handle is taken", () => {
    const taken = new Set(["gareth", "gareth-2"]);
    expect(handleFromEmail("gareth@example.com", (h) => taken.has(h))).toBe("gareth-3");
  });
});
