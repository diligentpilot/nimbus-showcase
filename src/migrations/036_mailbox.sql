-- 036 (unit 19): per-workspace connected email mailbox (Google / Zoho) state and IMAP cursor.
-- The app password itself is stored encrypted in `settings` (`MAILBOX_PASSWORD`) and never here.

CREATE TABLE IF NOT EXISTS mailbox_connections (
  workspace_id               text PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  provider                   text NOT NULL CHECK (provider IN ('google', 'zoho')),
  email                      text NOT NULL,
  from_name                  text NOT NULL DEFAULT '',
  smtp_host                  text NOT NULL,
  smtp_port                  int NOT NULL CHECK (smtp_port IN (465, 587)),
  imap_host                  text NOT NULL,
  imap_port                  int NOT NULL DEFAULT 993 CHECK (imap_port = 993),
  uid_validity               bigint,
  last_uid                   bigint NOT NULL DEFAULT 0,
  status                     text NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'paused', 'error')),
  consecutive_auth_failures  int NOT NULL DEFAULT 0,
  failed_uid_attempts        jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_checked_at            timestamptz,
  last_error                 text,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    ALTER TABLE public.mailbox_connections ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.mailbox_connections FROM anon, authenticated;
  END IF;
END
$$;
