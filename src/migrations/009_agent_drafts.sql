-- 009 agent drafts (unit 4.4): the plan Nimbus showed for "create an agent from a sentence". The spec is stored server-side when it is
-- proposed and create_agent only ever takes a draft id, so the plan the owner looked at is exactly what gets saved (spec_hash detects any
-- change to the stored row). A draft is not an agent: it never runs and expires after 24 hours. Composite (workspace_id, id) key, so an id from
-- another workspace never resolves.
CREATE TABLE IF NOT EXISTS assistant_agent_drafts (
  workspace_id    text NOT NULL REFERENCES workspaces(id),
  id              text NOT NULL,
  user_id         text NOT NULL,
  conversation_id text NOT NULL DEFAULT '',
  spec            jsonb NOT NULL,
  spec_hash       text NOT NULL,
  later           jsonb NOT NULL DEFAULT '[]'::jsonb,   -- setup items the owner chose to do later (not part of the plan, so not hashed)
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'created', 'superseded')),
  agent_id        text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX IF NOT EXISTS assistant_agent_drafts_open_idx ON assistant_agent_drafts (workspace_id, status, created_at);
