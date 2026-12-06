import type { MemberRepository } from "../application/ports";
import type { Member, MemberKind } from "../domain/member/Member";

/** Adapter: members and tokens tables in D1. */
export class D1MemberRepository implements MemberRepository {
  constructor(private readonly db: D1Database) {}

  /** The member owning an active (not revoked) token with this hash. */
  async findByTokenHash(tokenHash: string): Promise<Member | null> {
    const row = await this.db
      .prepare(
        `SELECT m.id, m.handle, m.kind FROM tokens t JOIN members m ON m.id = t.member_id
         WHERE t.token_hash = ? AND t.revoked_at IS NULL`,
      )
      .bind(tokenHash)
      .first<{ id: string; handle: string; kind: MemberKind }>();
    return row ? { id: row.id, handle: row.handle, kind: row.kind } : null;
  }

  async findByEmail(email: string): Promise<Member | null> {
    const row = await this.db
      .prepare("SELECT id, handle, kind FROM members WHERE email = ?")
      .bind(email.toLowerCase())
      .first<{ id: string; handle: string; kind: MemberKind }>();
    return row ? { id: row.id, handle: row.handle, kind: row.kind } : null;
  }

  async handlesStartingWith(prefix: string): Promise<Set<string>> {
    const escaped = prefix.replace(/[\\%_]/g, (c) => `\\${c}`);
    const { results } = await this.db
      .prepare("SELECT handle FROM members WHERE handle LIKE ? ESCAPE '\\'")
      .bind(`${escaped}%`)
      .all<{ handle: string }>();
    return new Set(results.map((r) => r.handle));
  }

  async createHuman(member: { id: string; handle: string; email: string }): Promise<void> {
    await this.db
      .prepare("INSERT INTO members (id, handle, kind, email) VALUES (?, ?, 'human', ?)")
      .bind(member.id, member.handle, member.email.toLowerCase())
      .run();
  }
}
