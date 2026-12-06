import { DomainError } from "../DomainError";

const VALID = /^[a-z0-9][a-z0-9_-]{0,79}$/;

/** Value object: a normalised channel name such as `dev-team`. */
export class ChannelName {
  private constructor(readonly value: string) {}

  static create(raw: string): ChannelName {
    const normalised = raw.trim().replace(/^#/, "").toLowerCase();
    if (!VALID.test(normalised)) {
      throw new DomainError(`Invalid channel name: ${JSON.stringify(raw)}`);
    }
    return new ChannelName(normalised);
  }
}
