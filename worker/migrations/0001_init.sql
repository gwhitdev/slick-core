-- Global (cross-channel) data lives in D1. Messages live in per-channel Durable Objects.
CREATE TABLE members (
  id          TEXT PRIMARY KEY,
  handle      TEXT NOT NULL UNIQUE,
  kind        TEXT NOT NULL CHECK (kind IN ('human', 'agent')),
  agent_type  TEXT,
  token_hash  TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE channels (
  name        TEXT PRIMARY KEY,
  topic       TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
