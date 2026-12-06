import type { ChannelMessageRepository } from "../application/ports";
import type { Message, Reaction, SearchHit } from "../domain/message/Message";

type Row = {
  seq: number;
  author_id: string;
  body: string;
  mentions: string;
  created_at: string;
  thread_root_seq: number | null;
  reply_count: number;
};

const COLUMNS = "seq, author_id, body, mentions, created_at, thread_root_seq, reply_count";

/**
 * Schema migrations for a channel's SQLite database, applied in order on startup.
 * Version 1 is the original APP-35 layout (CREATE IF NOT EXISTS, so channels
 * created before versioning upgrade cleanly).
 */
const MIGRATIONS: ReadonlyArray<(sql: SqlStorage) => void> = [
  (sql) =>
    sql.exec(`CREATE TABLE IF NOT EXISTS messages (
      seq        INTEGER PRIMARY KEY,
      author_id  TEXT NOT NULL,
      body       TEXT NOT NULL,
      mentions   TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`),
  (sql) => {
    sql.exec("ALTER TABLE messages ADD COLUMN thread_root_seq INTEGER");
    sql.exec("ALTER TABLE messages ADD COLUMN reply_count INTEGER NOT NULL DEFAULT 0");
    sql.exec("CREATE INDEX messages_thread ON messages(thread_root_seq, seq) WHERE thread_root_seq IS NOT NULL");
    sql.exec(`CREATE TABLE message_mentions (
      handle TEXT NOT NULL,
      seq    INTEGER NOT NULL,
      PRIMARY KEY (handle, seq)
    ) WITHOUT ROWID`);
    sql.exec(
      "INSERT INTO message_mentions (handle, seq) SELECT DISTINCT j.value, m.seq FROM messages m, json_each(m.mentions) j",
    );
    sql.exec(`CREATE TABLE read_cursors (
      member_id     TEXT PRIMARY KEY,
      last_read_seq INTEGER NOT NULL,
      updated_at    TEXT NOT NULL
    )`);
  },
  // APP-58: full-text search. Messages are never edited or deleted, so an insert trigger keeps it in step.
  (sql) => {
    sql.exec(`CREATE VIRTUAL TABLE messages_fts USING fts5(
      body, content='messages', content_rowid='seq', tokenize='unicode61 remove_diacritics 2'
    )`);
    sql.exec("INSERT INTO messages_fts (messages_fts) VALUES ('rebuild')");
    sql.exec(`CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts (rowid, body) VALUES (new.seq, new.body);
    END`);
  },
  // APP-58: emoji reactions, one row per member per emoji per message.
  (sql) =>
    sql.exec(`CREATE TABLE reactions (
      id         INTEGER PRIMARY KEY,
      seq        INTEGER NOT NULL,
      emoji      TEXT NOT NULL,
      member_id  TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (seq, emoji, member_id)
    )`),
];

function migrate(sql: SqlStorage): void {
  sql.exec("CREATE TABLE IF NOT EXISTS _schema (version INTEGER NOT NULL)");
  const current = sql.exec<{ version: number }>("SELECT version FROM _schema").toArray()[0]?.version ?? 0;
  if (current >= MIGRATIONS.length) return;
  for (let v = current; v < MIGRATIONS.length; v++) MIGRATIONS[v]!(sql);
  sql.exec("DELETE FROM _schema");
  sql.exec("INSERT INTO _schema (version) VALUES (?)", MIGRATIONS.length);
}

/** Adapter: stores a channel's messages in its Durable Object's SQLite database. */
export class SqliteChannelMessageRepository implements ChannelMessageRepository {
  constructor(
    private readonly sql: SqlStorage,
    private readonly channel: string,
  ) {
    migrate(sql);
  }

  lastSeq(): number {
    const row = this.sql.exec<{ s: number | null }>("SELECT MAX(seq) AS s FROM messages").one();
    return row.s ?? 0;
  }

  get(seq: number): Message | null {
    const row = this.sql.exec<Row>(`SELECT ${COLUMNS} FROM messages WHERE seq = ?`, seq).toArray()[0];
    return row ? this.toMessage(row, this.reactionsFor([seq]).get(seq)) : null;
  }

  append(m: Message): void {
    this.sql.exec(
      "INSERT INTO messages (seq, author_id, body, mentions, created_at, thread_root_seq) VALUES (?, ?, ?, ?, ?, ?)",
      m.seq,
      m.authorId,
      m.body,
      JSON.stringify(m.mentions),
      m.createdAt,
      m.threadRootSeq,
    );
    for (const handle of m.mentions) {
      this.sql.exec("INSERT OR IGNORE INTO message_mentions (handle, seq) VALUES (?, ?)", handle, m.seq);
    }
    if (m.threadRootSeq !== null) {
      this.sql.exec("UPDATE messages SET reply_count = reply_count + 1 WHERE seq = ?", m.threadRootSeq);
    }
  }

  listAfter(afterSeq: number, limit: number): Message[] {
    return this.rows(`SELECT ${COLUMNS} FROM messages WHERE seq > ? ORDER BY seq LIMIT ?`, afterSeq, limit);
  }

  listBefore(beforeSeq: number, limit: number): Message[] {
    return this.rows(
      `SELECT * FROM (SELECT ${COLUMNS} FROM messages WHERE seq < ? ORDER BY seq DESC LIMIT ?) ORDER BY seq`,
      beforeSeq,
      limit,
    );
  }

  listThread(rootSeq: number, afterSeq: number, limit: number): Message[] {
    return this.rows(
      `SELECT ${COLUMNS} FROM messages
       WHERE (seq = ?1 OR thread_root_seq = ?1) AND seq > ?2 ORDER BY seq LIMIT ?3`,
      rootSeq,
      afterSeq,
      limit,
    );
  }

  listMentions(handle: string, afterSeq: number, limit: number): Message[] {
    return this.rows(
      `SELECT ${COLUMNS.split(", ")
        .map((c) => `m.${c}`)
        .join(", ")}
       FROM message_mentions mm JOIN messages m ON m.seq = mm.seq
       WHERE mm.handle = ? AND mm.seq > ? ORDER BY mm.seq LIMIT ?`,
      handle,
      afterSeq,
      limit,
    );
  }

  /** Newest matches first. `fts` must come from SearchQuery (no user-written FTS syntax). */
  search(fts: string, limit: number): SearchHit[] {
    const rows = this.sql
      .exec<Row & { snippet: string }>(
        `SELECT ${COLUMNS.split(", ")
          .map((c) => `m.${c}`)
          .join(", ")}, snippet(messages_fts, 0, char(57344), char(57345), '…', 16) AS snippet
         FROM messages_fts JOIN messages m ON m.seq = messages_fts.rowid
         WHERE messages_fts MATCH ? ORDER BY m.seq DESC LIMIT ?`,
        fts,
        limit,
      )
      .toArray();
    const reactions = this.reactionsFor(rows.map((r) => r.seq));
    return rows.map((r) => ({ ...this.toMessage(r, reactions.get(r.seq)), snippet: r.snippet }));
  }

  /** Adds or removes one member's emoji (adding twice is a no-op). */
  react(seq: number, emoji: string, memberId: string, on: boolean, at: Date): void {
    if (on) {
      this.sql.exec(
        "INSERT OR IGNORE INTO reactions (seq, emoji, member_id, created_at) VALUES (?, ?, ?, ?)",
        seq,
        emoji,
        memberId,
        at.toISOString(),
      );
    } else {
      this.sql.exec("DELETE FROM reactions WHERE seq = ? AND emoji = ? AND member_id = ?", seq, emoji, memberId);
    }
  }

  /** The different emoji on a message. */
  reactionEmoji(seq: number): string[] {
    return this.sql
      .exec<{ emoji: string }>("SELECT DISTINCT emoji FROM reactions WHERE seq = ?", seq)
      .toArray()
      .map((r) => r.emoji);
  }

  /** Reactions for these messages, each list ordered by when its emoji was first used. */
  private reactionsFor(seqs: number[]): Map<number, Reaction[]> {
    const out = new Map<number, Reaction[]>();
    if (seqs.length === 0) return out;
    const rows = this.sql
      .exec<{ seq: number; emoji: string; member_id: string }>(
        `SELECT seq, emoji, member_id FROM reactions WHERE seq IN (${seqs.map(() => "?").join(",")})
         ORDER BY seq, id`,
        ...seqs,
      )
      .toArray();
    const lists = new Map<number, Map<string, string[]>>();
    for (const r of rows) {
      const byEmoji = lists.get(r.seq) ?? new Map<string, string[]>();
      lists.set(r.seq, byEmoji);
      byEmoji.set(r.emoji, [...(byEmoji.get(r.emoji) ?? []), r.member_id]);
    }
    for (const [seq, byEmoji] of lists) {
      out.set(
        seq,
        [...byEmoji].map(([emoji, memberIds]) => ({ emoji, memberIds })),
      );
    }
    return out;
  }

  readCursor(memberId: string): number {
    const row = this.sql
      .exec<{ s: number }>("SELECT last_read_seq AS s FROM read_cursors WHERE member_id = ?", memberId)
      .toArray()[0];
    return row?.s ?? 0;
  }

  /** Moves a member's read cursor forward (never back). Returns the stored value. */
  markRead(memberId: string, seq: number, at: Date): number {
    this.sql.exec(
      `INSERT INTO read_cursors (member_id, last_read_seq, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT(member_id) DO UPDATE SET
         last_read_seq = MAX(last_read_seq, excluded.last_read_seq),
         updated_at = excluded.updated_at`,
      memberId,
      seq,
      at.toISOString(),
    );
    return this.readCursor(memberId);
  }

  private rows(query: string, ...args: unknown[]): Message[] {
    const rows = this.sql.exec<Row>(query, ...args).toArray();
    const reactions = this.reactionsFor(rows.map((r) => r.seq));
    return rows.map((r) => this.toMessage(r, reactions.get(r.seq)));
  }

  private toMessage(r: Row, reactions?: Reaction[]): Message {
    return {
      channel: this.channel,
      seq: r.seq,
      authorId: r.author_id,
      body: r.body,
      mentions: JSON.parse(r.mentions) as string[],
      createdAt: r.created_at,
      threadRootSeq: r.thread_root_seq,
      replyCount: r.reply_count,
      ...(reactions?.length ? { reactions } : {}),
    };
  }
}
