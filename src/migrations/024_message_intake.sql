-- 024 safe message intake & send-once outbox (unit 11.1).

CREATE TABLE IF NOT EXISTS inbound_messages (
  workspace_id text NOT NULL,
  channel      text NOT NULL CHECK (channel IN ('email', 'whatsapp')),
  dedupe_key   text NOT NULL,
  lead_id      text NOT NULL,
  text         text NOT NULL,
  meta         jsonb NOT NULL DEFAULT '{}'::jsonb,
  automatic    boolean NOT NULL DEFAULT false,
  status       text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processing', 'done', 'failed')),
  attempts     int NOT NULL DEFAULT 0,
  error        text,
  received_at  timestamptz NOT NULL DEFAULT now(),
  claimed_at   timestamptz,
  done_at      timestamptz,
  PRIMARY KEY (workspace_id, channel, dedupe_key),
  FOREIGN KEY (workspace_id, lead_id) REFERENCES leads(workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS inbound_messages_ws_status_idx
  ON inbound_messages (workspace_id, status, received_at);

CREATE TABLE IF NOT EXISTS outbound_messages (
  workspace_id text NOT NULL,
  send_key     text NOT NULL,
  lead_id      text NOT NULL,
  channel      text NOT NULL CHECK (channel IN ('email', 'whatsapp')),
  state        text NOT NULL DEFAULT 'sending' CHECK (state IN ('sending', 'sent', 'failed', 'unknown')),
  draft        jsonb,
  external_id  text,
  error        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, send_key),
  FOREIGN KEY (workspace_id, lead_id) REFERENCES leads(workspace_id, id) ON DELETE CASCADE
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    ALTER TABLE public.inbound_messages ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.inbound_messages FROM anon, authenticated;
    ALTER TABLE public.outbound_messages ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.outbound_messages FROM anon, authenticated;
  END IF;
END
$$;
