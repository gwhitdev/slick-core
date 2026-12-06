import { AgentToken } from "../domain/member/AgentToken";
import type { Member } from "../domain/member/Member";
import type { MemberRepository } from "./ports";

/** Use case: resolve the member behind an Authorization header, or null. */
export class AuthenticateMember {
  constructor(private readonly members: MemberRepository) {}

  async fromAuthorizationHeader(header: string | null): Promise<Member | null> {
    const token = AgentToken.fromAuthorizationHeader(header);
    if (!token) return null;
    return this.members.findByTokenHash(await token.hash());
  }
}
