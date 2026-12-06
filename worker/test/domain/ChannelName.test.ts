import { describe, expect, it } from "vitest";
import { ChannelName } from "../../src/domain/channel/ChannelName";

describe("ChannelName", () => {
  it("normalises to lowercase and strips a leading #", () => {
    expect(ChannelName.create("#Dev-Team").value).toBe("dev-team");
  });

  it.each(["", "   ", "has space", "bad!char", "x".repeat(81)])("rejects invalid name %j", (raw) => {
    expect(() => ChannelName.create(raw)).toThrow(/invalid channel name/i);
  });
});
