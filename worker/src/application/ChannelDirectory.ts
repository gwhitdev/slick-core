import { ChannelName } from "../domain/channel/ChannelName";
import { DomainError } from "../domain/DomainError";
import type { AuditLog } from "./ports";

export interface ChannelSummary {
  name: string;
  topic: string;
  createdAt: string;
  joined: boolean;
}

export interface ChannelMemberSummary {
  id: string;
  handle: string;
  kind: "human" | "agent";
}

/** Port: the global channel index and memberships (D1). */
export interface ChannelDirectoryStore {
  exists(name: string): Promise<boolean>;
  list(memberId: string): Promise<ChannelSummary[]>;
  /** Creates the channel and joins the creator; false if the name is taken. */
  create(name: string, topic: string, creatorId: string): Promise<boolean>;
  join(name: string, memberId: string): Promise<void>;
  members(name: string): Promise<ChannelMemberSummary[]>;
}

export const MAX_TOPIC_LENGTH = 250;

export class ConflictError extends DomainError {}
export class NotFoundError extends DomainError {}

/** Use cases for the channel list (as opposed to one channel's messages). */
export class ChannelDirectory {
  constructor(
    private readonly store: ChannelDirectoryStore,
    private readonly audit: AuditLog,
  ) {}

  list(memberId: string): Promise<ChannelSummary[]> {
    return this.store.list(memberId);
  }

  async create(rawName: string, rawTopic: unknown, creatorId: string): Promise<ChannelSummary> {
    const name = ChannelName.create(String(rawName ?? "")).value;
    const topic = typeof rawTopic === "string" ? rawTopic.trim() : "";
    if (topic.length > MAX_TOPIC_LENGTH) throw new DomainError(`Topic is too long (max ${MAX_TOPIC_LENGTH})`);
    if (!(await this.store.create(name, topic, creatorId))) throw new ConflictError(`#${name} already exists`);
    await this.audit.record({ actorId: creatorId, action: "channel.create", target: name, detail: { topic } });
    return { name, topic, createdAt: new Date().toISOString(), joined: true };
  }

  /** Normalises the name and checks the channel exists. */
  async require(rawName: string): Promise<string> {
    let name: string;
    try {
      name = ChannelName.create(rawName).value;
    } catch {
      throw new NotFoundError(`No channel #${rawName}`);
    }
    if (!(await this.store.exists(name))) throw new NotFoundError(`No channel #${name}`);
    return name;
  }

  async join(rawName: string, memberId: string): Promise<void> {
    await this.store.join(await this.require(rawName), memberId);
  }

  async members(rawName: string): Promise<ChannelMemberSummary[]> {
    return this.store.members(await this.require(rawName));
  }
}
