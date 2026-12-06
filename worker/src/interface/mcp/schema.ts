// Tool argument schemas for /mcp without zod (APP-64): each field knows its JSON Schema
// (published in tools/list) and how to check a value. Only what the tools use.

export type Presence = "required" | "optional" | "default";

export interface Field<T, P extends Presence = "required"> {
  readonly schema: Record<string, unknown>;
  readonly presence: P;
  readonly fallback?: T;
  /** Returns the value or throws a message (without the field name). */
  check(value: unknown): T;
}

type Out<F> = F extends Field<infer T, infer P> ? (P extends "optional" ? T | undefined : T) : never;
export type Args<Shape extends Record<string, Field<unknown, Presence>>> = { [K in keyof Shape]: Out<Shape[K]> };

export interface ObjectSchema<A> {
  readonly jsonSchema: Record<string, unknown>;
  /** Checks arguments, filling defaults; throws an Error naming the first bad field. */
  parse(value: unknown): A;
}

const described = (schema: Record<string, unknown>, description?: string) =>
  description ? { ...schema, description } : schema;

const field = <T>(schema: Record<string, unknown>, check: (v: unknown) => T): Field<T> => ({
  schema,
  presence: "required",
  check,
});

function string(description?: string): Field<string> {
  return field(described({ type: "string" }, description), (v) => {
    if (typeof v !== "string") throw "expected a string";
    return v;
  });
}

function int(range: { min?: number; max?: number } = {}, description?: string): Field<number> {
  const schema: Record<string, unknown> = { type: "integer" };
  if (range.min !== undefined) schema.minimum = range.min;
  if (range.max !== undefined) schema.maximum = range.max;
  return field(described(schema, description), (v) => {
    if (typeof v !== "number" || !Number.isInteger(v)) throw "expected an integer";
    if (range.min !== undefined && v < range.min) throw `must be at least ${range.min}`;
    if (range.max !== undefined && v > range.max) throw `must be at most ${range.max}`;
    return v;
  });
}

function boolean(description?: string): Field<boolean> {
  return field(described({ type: "boolean" }, description), (v) => {
    if (typeof v !== "boolean") throw "expected true or false";
    return v;
  });
}

function enumOf<const V extends string>(values: readonly V[], description?: string): Field<V> {
  return field(described({ type: "string", enum: [...values] }, description), (v) => {
    if (typeof v !== "string" || !(values as readonly string[]).includes(v))
      throw `expected one of ${values.join(", ")}`;
    return v as V;
  });
}

function nullable<T>(f: Field<T>): Field<T | null> {
  return field({ ...f.schema, type: [f.schema.type, "null"] }, (v) => {
    if (v === null) return null;
    try {
      return f.check(v);
    } catch (err) {
      throw `${err} or null`;
    }
  });
}

/** May be left out; comes through as undefined. */
function optional<T>(f: Field<T>, description?: string): Field<T, "optional"> {
  return { ...f, schema: described(f.schema, description ?? (f.schema.description as string)), presence: "optional" };
}

/** May be left out; comes through as `value`. */
function withDefault<T>(f: Field<T>, value: T): Field<T, "default"> {
  return { ...f, schema: { ...f.schema, default: value }, presence: "default", fallback: value };
}

function object<Shape extends Record<string, Field<unknown, Presence>>>(shape: Shape): ObjectSchema<Args<Shape>> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [k, f] of Object.entries(shape)) {
    properties[k] = f.schema;
    if (f.presence === "required") required.push(k);
  }
  const jsonSchema = { type: "object", properties, ...(required.length ? { required } : {}) };
  return {
    jsonSchema,
    parse(value) {
      if (value === undefined || value === null) value = {};
      if (typeof value !== "object" || Array.isArray(value)) throw new Error("arguments: expected an object");
      const input = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, f] of Object.entries(shape)) {
        const v = input[k];
        if (v === undefined) {
          if (f.presence === "required") throw new Error(`${k}: required`);
          out[k] = f.presence === "default" ? f.fallback : undefined;
          continue;
        }
        try {
          out[k] = f.check(v);
        } catch (err) {
          throw new Error(`${k}: ${err instanceof Error ? err.message : err}`);
        }
      }
      return out as Args<Shape>;
    },
  };
}

export const s = { string, int, boolean, enumOf, nullable, optional, withDefault, object };
