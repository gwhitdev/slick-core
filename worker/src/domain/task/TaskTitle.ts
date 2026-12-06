import { DomainError } from "../DomainError";

/** Value object: a task's one-line title. */
export class TaskTitle {
  static readonly MAX_CHARS = 200;

  private constructor(readonly value: string) {}

  static create(raw: unknown): TaskTitle {
    const value = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
    if (!value) throw new DomainError("A task needs a title");
    if (value.length > TaskTitle.MAX_CHARS) {
      throw new DomainError(`A task title can be at most ${TaskTitle.MAX_CHARS} characters`);
    }
    return new TaskTitle(value);
  }
}
