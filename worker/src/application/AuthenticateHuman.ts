import { handleFromEmail } from "../domain/member/Handle";
import type { Member } from "../domain/member/Member";
import type { AuditLog, MemberRepository } from "./ports";

/**
 * Use case: map a person Cloudflare Access has let in to a Slick member,
 * creating one on first sign-in. Access decides who may sign in at all.
 */
export class AuthenticateHuman {
  constructor(
    private readonly members: MemberRepository,
    private readonly audit: AuditLog,
  ) {}

  async fromEmail(email: string): Promise<Member> {
    const existing = await this.members.findByEmail(email);
    if (existing) return existing;

    const taken = await this.members.handlesStartingWith(handleFromEmail(email, () => false));
    const handle = handleFromEmail(email, (h) => taken.has(h));
    const id = `m_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    try {
      await this.members.createHuman({ id, handle, email });
    } catch (err) {
      // Lost a race with a concurrent first sign-in for the same email.
      const raced = await this.members.findByEmail(email);
      if (raced) return raced;
      throw err;
    }
    await this.audit.record({ actorId: id, action: "member.create", target: id, detail: { email, handle } });
    return { id, handle, kind: "human" };
  }
}
