-- A human's reason when deciding an approval (APP-51).
ALTER TABLE approvals ADD COLUMN note TEXT;
CREATE INDEX approvals_channel ON approvals(channel, requested_at);
