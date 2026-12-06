export type MemberKind = "human" | "agent";

/** A participant in Slick: you, or an AI agent. */
export interface Member {
  readonly id: string;
  readonly handle: string;
  readonly kind: MemberKind;
}
