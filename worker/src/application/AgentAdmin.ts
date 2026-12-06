import { DomainError } from "../domain/DomainError";
import { AgentToken } from "../domain/member/AgentToken";
import type { Member } from "../domain/member/Member";
import { ConflictError, NotFoundError } from "./ChannelDirectory";
import type { AuditLog } from "./ports";

const HANDLE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const AGENT_TYPE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export interface TokenSummary {
  id: string;
  label: string;
  createdAt: string;
  revokedAt: string | null;
}

/** Port: agent members and their tokens (D1). */
export interface AgentStore {
  createAgent(agent: { id: string; handle: string; agentType: string }): Promise<boolean>;
  isAgent(memberId: string): Promise<boolean>;
  addToken(token: { id: string; memberId: string; hash: string; label: string }): Promise<void>;
  listTokens(memberId: string): Promise<TokenSummary[]>;
  /** Revokes an active token; returns its member id, or null if unknown or already revoked. */
  revokeToken(tokenId: string): Promise<string | null>;
}

export interface IssuedToken {
  tokenId: string;
  /** The secret. Shown once; only its hash is stored. */
  token: string;
}

/** Use cases for registering agents and managing their tokens. Humans only. */
export class AgentAdmin {
  constructor(
    private readonly store: AgentStore,
    private readonly audit: AuditLog,
  ) {}

  async register(actor: Member, rawHandle: unknown, rawType: unknown): Promise<{ member: Member } & IssuedToken> {
    requireHuman(actor);
    const handle = String(rawHandle ?? "")
      .trim()
      .replace(/^@/, "")
      .toLowerCase();
    const agentType = String(rawType ?? "")
      .trim()
      .toLowerCase();
    if (!HANDLE.test(handle)) throw new DomainError(`Invalid handle: ${JSON.stringify(rawHandle)}`);
    if (!AGENT_TYPE.test(agentType)) throw new DomainError(`Invalid agent type: ${JSON.stringify(rawType)}`);

    const id = `m_${handle}`;
    if (!(await this.store.createAgent({ id, handle, agentType }))) throw new ConflictError(`@${handle} is taken`);
    await this.audit.record({ actorId: actor.id, action: "agent.create", target: id, detail: { handle, agentType } });
    const issued = await this.issue(actor, id, "initial");
    return { member: { id, handle, kind: "agent" }, ...issued };
  }

  async issueToken(actor: Member, memberId: string, rawLabel: unknown): Promise<IssuedToken> {
    requireHuman(actor);
    if (!(await this.store.isAgent(memberId))) throw new NotFoundError(`No agent ${memberId}`);
    return this.issue(actor, memberId, typeof rawLabel === "string" ? rawLabel.trim().slice(0, 80) : "");
  }

  async listTokens(actor: Member, memberId: string): Promise<TokenSummary[]> {
    requireHuman(actor);
    if (!(await this.store.isAgent(memberId))) throw new NotFoundError(`No agent ${memberId}`);
    return this.store.listTokens(memberId);
  }

  async revokeToken(actor: Member, tokenId: string): Promise<void> {
    requireHuman(actor);
    const memberId = await this.store.revokeToken(tokenId);
    if (!memberId) throw new NotFoundError(`No active token ${tokenId}`);
    await this.audit.record({ actorId: actor.id, action: "token.revoke", target: memberId, detail: { tokenId } });
  }

  private async issue(actor: Member, memberId: string, label: string): Promise<IssuedToken> {
    const token = AgentToken.generate();
    const tokenId = `t_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await this.store.addToken({ id: tokenId, memberId, hash: await token.hash(), label });
    await this.audit.record({
      actorId: actor.id,
      action: "token.create",
      target: memberId,
      detail: { tokenId, label },
    });
    return { tokenId, token: token.value };
  }
}

export class ForbiddenError extends DomainError {}

function requireHuman(actor: Member): void {
  if (actor.kind !== "human") throw new ForbiddenError("Only people can manage agents");
}
