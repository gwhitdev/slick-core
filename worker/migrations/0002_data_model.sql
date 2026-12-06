-- APP-40: global data model. Per-channel data (messages, threads, mentions, read
-- cursors) lives in each channel's Durable Object.
-- Timestamps are ISO-8601 UTC text, like 0001.

-- Tokens move out of members so an agent can hold several and each can be revoked.
CREATE TABLE tokens (
  id          TEXT PRIMARY KEY,
  member_id   TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL UNIQUE,
  label       TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  revoked_at  TEXT
);
CREATE INDEX tokens_member ON tokens(member_id);

INSERT INTO tokens (id, member_id, token_hash)
  SELECT 't_' || lower(hex(randomblob(8))), id, token_hash FROM members WHERE token_hash IS NOT NULL;

ALTER TABLE members DROP COLUMN token_hash;
ALTER TABLE members ADD COLUMN config TEXT NOT NULL DEFAULT '{}';
ALTER TABLE members ADD COLUMN email TEXT;
CREATE UNIQUE INDEX members_email ON members(email) WHERE email IS NOT NULL;

ALTER TABLE channels ADD COLUMN created_by TEXT;
ALTER TABLE channels ADD COLUMN archived_at TEXT;

CREATE TABLE channel_members (
  channel    TEXT NOT NULL REFERENCES channels(name) ON DELETE CASCADE,
  member_id  TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  joined_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (channel, member_id)
);
CREATE INDEX channel_members_member ON channel_members(member_id);

-- One agent run, triggered by a message (usually an @mention).
CREATE TABLE runs (
  id           TEXT PRIMARY KEY,
  agent_id     TEXT NOT NULL,
  channel      TEXT NOT NULL,
  trigger_seq  INTEGER NOT NULL,
  thread_root_seq INTEGER,
  harness      TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'queued'
               CHECK (status IN ('queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled')),
  session_id   TEXT,
  cost_usd     REAL,
  error        TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  started_at   TEXT,
  ended_at     TEXT
);
CREATE INDEX runs_agent ON runs(agent_id, created_at);
CREATE INDEX runs_channel ON runs(channel, created_at);

-- A tool call an agent wants to make, waiting for a human decision.
CREATE TABLE approvals (
  id            TEXT PRIMARY KEY,
  run_id        TEXT NOT NULL,
  channel       TEXT NOT NULL,
  kind          TEXT NOT NULL,
  summary       TEXT NOT NULL,
  payload       TEXT NOT NULL DEFAULT '{}',
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  requested_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  decided_by    TEXT,
  decided_at    TEXT
);
CREATE INDEX approvals_pending ON approvals(status, requested_at);
CREATE INDEX approvals_run ON approvals(run_id);

-- Append-only record of security-relevant actions.
CREATE TABLE audit_log (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  actor_id  TEXT,
  action    TEXT NOT NULL,
  target    TEXT,
  detail    TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_log_at ON audit_log(at);
