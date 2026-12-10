-- 012 assistant jobs (unit 6.7): the persistent task ledger Nimbus keeps per conversation, so it never re-plans from scratch each turn.
-- One row per job the owner asked for: goal in the owner's words (capped), status, steps with their state, the current blocker and what was
-- already tried, and what happens next. Small on purpose: it is read into every turn's snapshot. Workspace scoped like every tenant table.
CREATE TABLE IF NOT EXISTS assistant_jobs (
  workspace_id    text NOT NULL REFERENCES workspaces(id),
  id              text NOT NULL,
  conversation_id text NOT NULL DEFAULT '',
  user_id         text NOT NULL DEFAULT '',
  goal            text NOT NULL,
  status          text NOT NULL DEFAULT 'planning' CHECK (status IN ('planning', 'working', 'waiting_on_owner', 'blocked', 'done', 'failed', 'cancelled')),
  steps           jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{id, text, state: pending|doing|done|failed|skipped, result?, kind?, attempts?}]
  blocker         jsonb,                                -- {kind, detail, resolver, since} or null
  tried           jsonb NOT NULL DEFAULT '[]'::jsonb,   -- what each resolver already did: [{kind, resolver, at, done}] (so the next turn does not repeat it)
  next_action     text NOT NULL DEFAULT '',
  stalled         int  NOT NULL DEFAULT 0,              -- turns in a row that took action but recorded no progress
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  closed_at       timestamptz,
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX IF NOT EXISTS assistant_jobs_open_idx ON assistant_jobs (workspace_id, conversation_id, status);
