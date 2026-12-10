-- 025 reply agent (unit 11.2): who answers incoming messages, and the queue of replies to write.

CREATE TABLE IF NOT EXISTS reply_settings (
  workspace_id       text NOT NULL REFERENCES workspaces(id),
  id                 text NOT NULL,
  agent_id           text,  -- NULL = the workspace responder
  enabled            boolean NOT NULL DEFAULT false,
  audience           text NOT NULL DEFAULT 'everyone' CHECK (audience IN ('everyone', 'contacts', 'campaigns')),
  new_people_per_day int NOT NULL DEFAULT 200 CHECK (new_people_per_day >= 0), -- 0 = no limit
  autonomy           text NOT NULL DEFAULT 'acts_alone' CHECK (autonomy IN ('asks_first', 'acts_alone')),
  instructions       text NOT NULL DEFAULT '',
  channels           jsonb NOT NULL DEFAULT '["email","whatsapp"]'::jsonb,
  booking_link       text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, agent_id) REFERENCES agents (workspace_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS reply_settings_agent_uq ON reply_settings (workspace_id, agent_id) WHERE agent_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS reply_settings_front_uq ON reply_settings (workspace_id) WHERE agent_id IS NULL;

CREATE TABLE IF NOT EXISTS reply_runs (
  workspace_id     text NOT NULL,
  id               bigserial,
  lead_id          text NOT NULL,
  setting_id       text NOT NULL,
  channel          text NOT NULL CHECK (channel IN ('email', 'whatsapp')),
  trigger_event_id bigint,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed', 'cancelled')),
  due_at           timestamptz NOT NULL,
  claimed_at       timestamptz,
  attempts         int NOT NULL DEFAULT 0,
  decision         jsonb NOT NULL DEFAULT '{}'::jsonb,
  error            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, lead_id) REFERENCES leads (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, setting_id) REFERENCES reply_settings (workspace_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS reply_runs_one_pending ON reply_runs (workspace_id, lead_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS reply_runs_due_idx ON reply_runs (workspace_id, status, due_at);
CREATE INDEX IF NOT EXISTS reply_runs_lead_idx ON reply_runs (workspace_id, lead_id, id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    ALTER TABLE public.reply_settings ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.reply_settings FROM anon, authenticated;
    ALTER TABLE public.reply_runs ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.reply_runs FROM anon, authenticated;
  END IF;
END
$$;
