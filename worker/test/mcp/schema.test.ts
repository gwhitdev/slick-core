import { describe, expect, it } from "vitest";
import { s } from "../../src/interface/mcp/schema";

const args = s.object({
  channel: s.string("Channel name"),
  after_seq: s.optional(s.int({ min: 0 }, "Cursor")),
  limit: s.withDefault(s.int({ min: 1, max: 50 }), 20),
  status: s.optional(s.enumOf(["open", "done"] as const)),
  assignee: s.optional(s.nullable(s.string())),
  remove: s.withDefault(s.boolean(), false),
});

describe("MCP argument schemas (APP-64)", () => {
  it("publishes plain JSON Schema", () => {
    expect(args.jsonSchema).toEqual({
      type: "object",
      properties: {
        channel: { type: "string", description: "Channel name" },
        after_seq: { type: "integer", minimum: 0, description: "Cursor" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
        status: { type: "string", enum: ["open", "done"] },
        assignee: { type: ["string", "null"] },
        remove: { type: "boolean", default: false },
      },
      required: ["channel"],
    });
    expect(s.object({}).jsonSchema).toEqual({ type: "object", properties: {} });
  });

  it("parses valid arguments, filling defaults", () => {
    expect(args.parse({ channel: "general" })).toEqual({
      channel: "general",
      after_seq: undefined,
      limit: 20,
      status: undefined,
      assignee: undefined,
      remove: false,
    });
    expect(args.parse({ channel: "g", after_seq: 0, limit: 50, status: "done", assignee: null, remove: true })).toEqual(
      { channel: "g", after_seq: 0, limit: 50, status: "done", assignee: null, remove: true },
    );
  });

  it.each([
    [{}, /channel: required/],
    [{ channel: 5 }, /channel: expected a string/],
    [{ channel: "g", after_seq: -1 }, /after_seq: must be at least 0/],
    [{ channel: "g", after_seq: 1.5 }, /after_seq: expected an integer/],
    [{ channel: "g", limit: 51 }, /limit: must be at most 50/],
    [{ channel: "g", status: "nope" }, /status: expected one of open, done/],
    [{ channel: "g", remove: "yes" }, /remove: expected true or false/],
    [{ channel: "g", assignee: 3 }, /assignee: expected a string or null/],
    ["nope", /arguments: expected an object/],
  ])("rejects %j", (input, error) => {
    expect(() => args.parse(input)).toThrow(error);
  });

  it("treats a missing object as empty and ignores unknown keys", () => {
    expect(s.object({}).parse(undefined)).toEqual({});
    expect(args.parse({ channel: "g", extra: 1 })).not.toHaveProperty("extra");
  });
});
