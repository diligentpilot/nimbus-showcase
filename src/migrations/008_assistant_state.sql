-- 008 assistant state (unit 4.3): the Nimbus thread, parked tool calls awaiting a human, the audit trail and daily usage, all per workspace.
-- One continuous conversation per user per workspace (unique index below). Composite (workspace_id, ...) keys so a row can never point at
-- another workspace's conversation.
CREATE TABLE IF NOT EXISTS chat_conversations (
  workspace_id       text NOT NULL REFERENCES workspaces(id),
  id                 text NOT NULL,
  user_id            text NOT NULL,                 -- session user id, or key:<api key id>
  title              text NOT NULL DEFAULT '',
  summary            text NOT NULL DEFAULT '',      -- deterministic extractive summary of the oldest turns
  summarized_through int  NOT NULL DEFAULT 0,       -- highest chat_messages.seq folded into the summary
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS chat_conversations_user_uq ON chat_conversations (workspace_id, user_id);

CREATE TABLE IF NOT EXISTS chat_messages (
  workspace_id    text NOT NULL REFERENCES workspaces(id),
  id              text NOT NULL,
  conversation_id text NOT NULL,
  seq             int  NOT NULL,
  role            text NOT NULL CHECK (role IN ('user', 'assistant')),
  content         text NOT NULL DEFAULT '',
  tool_calls      jsonb NOT NULL DEFAULT '[]'::jsonb,
  blocks          jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, conversation_id) REFERENCES chat_conversations (workspace_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS chat_messages_seq_uq ON chat_messages (workspace_id, conversation_id, seq);

-- A tool call the model asked for that needs a human. id = the model's tool call id. Only a human decision through the approvals route runs it.
CREATE TABLE IF NOT EXISTS assistant_pending (
  workspace_id    text NOT NULL REFERENCES workspaces(id),
  id              text NOT NULL,
  conversation_id text NOT NULL,
  user_id         text NOT NULL,                    -- whose turn produced the call
  tool            text NOT NULL,
  args            jsonb NOT NULL DEFAULT '{}'::jsonb,
  summary         text NOT NULL DEFAULT '',
  risk            text NOT NULL,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  decided_by      text,
  decided_at      timestamptz,
  expires_at      timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, conversation_id) REFERENCES chat_conversations (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS assistant_pending_open_idx ON assistant_pending (workspace_id, status, created_at);

-- Drafts the assistant queued (engine approvals rows). flagged = an approve_item for it was parked in the same turn, so that approval refuses once.
CREATE TABLE IF NOT EXISTS assistant_created_approvals (
  workspace_id    text NOT NULL REFERENCES workspaces(id),
  approval_id     bigint NOT NULL,
  conversation_id text NOT NULL DEFAULT '',
  turn_id         text NOT NULL DEFAULT '',
  user_id         text NOT NULL DEFAULT '',
  flagged         boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, approval_id)
);

-- One row per audit record of a tool call (a parked call has a pending row and, later, a decision row). args_preview is redacted and capped.
CREATE TABLE IF NOT EXISTS assistant_audit (
  workspace_id    text NOT NULL REFERENCES workspaces(id),
  id              bigserial,
  ts              timestamptz NOT NULL DEFAULT now(),
  user_id         text NOT NULL,
  role            text NOT NULL,
  conversation_id text NOT NULL DEFAULT '',
  tool_call_id    text NOT NULL DEFAULT '',
  tool            text NOT NULL,
  risk            text NOT NULL,
  outcome         text NOT NULL,
  args_preview    text NOT NULL DEFAULT '',
  duration_ms     int  NOT NULL DEFAULT 0,
  error           text,
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX IF NOT EXISTS assistant_audit_ts_idx ON assistant_audit (workspace_id, ts);

CREATE TABLE IF NOT EXISTS assistant_usage (
  workspace_id  text NOT NULL REFERENCES workspaces(id),
  day           date NOT NULL,
  input_tokens  bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  cost_usd      numeric(14, 6) NOT NULL DEFAULT 0,
  requests      int NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, day)
);
