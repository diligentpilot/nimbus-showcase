-- 027 (unit 13): a request that ran out of steps carries on in the background. At most one per conversation; the row goes when the work
-- stops (finished, needs the owner, superseded by a new message, or out of rounds). run_id lets a round tell that it was replaced.
CREATE TABLE IF NOT EXISTS assistant_continuations (
  workspace_id    text NOT NULL REFERENCES workspaces(id),
  conversation_id text NOT NULL,
  user_id         text NOT NULL,
  request         text NOT NULL,
  done            jsonb NOT NULL DEFAULT '[]'::jsonb,   -- one line per finished tool call, so a later round does not do it again
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running')),
  run_id          text NOT NULL,
  rounds_left     int  NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, conversation_id)
);
