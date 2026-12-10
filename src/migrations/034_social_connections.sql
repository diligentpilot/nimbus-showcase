-- 034 (unit 18): the platform holds one Zernio key. This records which Zernio profile belongs to which business. Only the system writes it,
-- never a business's own settings, so no business can point itself at another's accounts.
CREATE TABLE IF NOT EXISTS social_connections (
  workspace_id text PRIMARY KEY REFERENCES workspaces(id),
  profile_id   text NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    ALTER TABLE public.social_connections ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.social_connections FROM anon, authenticated;
  END IF;
END
$$;
