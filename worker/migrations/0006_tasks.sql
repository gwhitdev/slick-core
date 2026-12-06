-- Tasks people and agents track in a channel (APP-58).
CREATE TABLE tasks (
  id          TEXT PRIMARY KEY,
  channel     TEXT NOT NULL REFERENCES channels(name) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'done', 'cancelled')),
  assignee_id TEXT REFERENCES members(id) ON DELETE SET NULL,
  created_by  TEXT NOT NULL,
  source_seq  INTEGER,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX tasks_channel_status ON tasks(channel, status, created_at);
CREATE INDEX tasks_assignee_status ON tasks(assignee_id, status) WHERE assignee_id IS NOT NULL;
