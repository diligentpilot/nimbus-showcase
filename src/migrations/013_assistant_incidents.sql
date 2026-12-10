-- 013 assistant incidents (unit 6.7): what went wrong in a Nimbus turn, captured automatically so every real failure can become a regression
-- test. De-duplicated by fingerprint (kind + tool sequence + blocker). `context` holds a redacted turn timeline, the open job, the snapshot
-- and a capped excerpt of the last messages with secrets, phone numbers and email addresses removed. Kept 30 days (purged on write).
-- Readable only by the workspace owner or admin (and the developer CLI); never exposed to members or viewers.
CREATE TABLE IF NOT EXISTS assistant_incidents (
  workspace_id    text NOT NULL REFERENCES workspaces(id),
  id              text NOT NULL,
  conversation_id text NOT NULL DEFAULT '',
  job_id          text,
  kind            text NOT NULL CHECK (kind IN ('aborted', 'empty_answer', 'loop', 'max_steps', 'provider_error', 'tool_error', 'capability_gap', 'owner_unhappy')),
  fingerprint     text NOT NULL,
  count           int  NOT NULL DEFAULT 1,
  first_seen      timestamptz NOT NULL DEFAULT now(),
  last_seen       timestamptz NOT NULL DEFAULT now(),
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'investigating', 'fixed', 'wontfix')),
  context         jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX IF NOT EXISTS assistant_incidents_fp_idx ON assistant_incidents (workspace_id, fingerprint, status);
CREATE INDEX IF NOT EXISTS assistant_incidents_seen_idx ON assistant_incidents (workspace_id, last_seen);
