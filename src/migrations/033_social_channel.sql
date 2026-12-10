-- 033 (unit 18): Instagram and other social channels through Zernio. One channel, 'social'; the platform is detail on the message.
ALTER TABLE inbound_messages DROP CONSTRAINT IF EXISTS inbound_messages_channel_check;
ALTER TABLE inbound_messages ADD CONSTRAINT inbound_messages_channel_check CHECK (channel IN ('email', 'whatsapp', 'social'));
ALTER TABLE outbound_messages DROP CONSTRAINT IF EXISTS outbound_messages_channel_check;
ALTER TABLE outbound_messages ADD CONSTRAINT outbound_messages_channel_check CHECK (channel IN ('email', 'whatsapp', 'voice', 'social'));
ALTER TABLE reply_runs DROP CONSTRAINT IF EXISTS reply_runs_channel_check;
ALTER TABLE reply_runs ADD CONSTRAINT reply_runs_channel_check CHECK (channel IN ('email', 'whatsapp', 'social'));

-- Comment-to-DM automations set up from Nimbus. Zernio runs them; this record is how a comment they cover is not also answered.
CREATE TABLE IF NOT EXISTS social_automations (
  workspace_id     text NOT NULL REFERENCES workspaces(id),
  id               text NOT NULL,
  zernio_id        text NOT NULL,
  account_id       text NOT NULL,
  name             text NOT NULL,
  platform_post_id text,
  keywords         jsonb NOT NULL DEFAULT '[]'::jsonb,
  match_mode       text NOT NULL DEFAULT 'word' CHECK (match_mode IN ('contains', 'word', 'exact')),
  message          text NOT NULL,
  public_reply     text,
  active           boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    ALTER TABLE public.social_automations ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.social_automations FROM anon, authenticated;
  END IF;
END
$$;
