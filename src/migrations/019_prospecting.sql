-- 019 prospecting (unit 8.3): workspace-scoped prospecting searches and candidate lists.
-- Deleting a lead cascades to remove its candidate link rows; expired searches and Places display fields are bounded by TTL.

CREATE TABLE IF NOT EXISTS prospect_searches (
  workspace_id    text NOT NULL REFERENCES workspaces(id),
  id              text NOT NULL,
  user_id         text NOT NULL,
  query           text NOT NULL,
  location        text NOT NULL,
  status          text NOT NULL CHECK (status IN ('open', 'added', 'expired')),
  requested_count int NOT NULL CHECK (requested_count >= 1 AND requested_count <= 100),
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  cost_inr        numeric(12, 4) NOT NULL DEFAULT 0 CHECK (cost_inr >= 0),
  source_summary  jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS prospect_searches_created_idx ON prospect_searches (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS prospect_searches_expiry_idx ON prospect_searches (workspace_id, expires_at);

CREATE TABLE IF NOT EXISTS prospect_candidates (
  workspace_id         text NOT NULL REFERENCES workspaces(id),
  search_id            text NOT NULL,
  id                   text NOT NULL,
  rank                 int NOT NULL DEFAULT 0,
  source               text NOT NULL,
  source_id            text NOT NULL,
  source_url           text,
  name                 text NOT NULL,
  address              text,
  city                 text,
  state                text,
  phone                text,
  website              text,
  categories           jsonb NOT NULL DEFAULT '[]'::jsonb,
  match                text NOT NULL CHECK (match IN ('yes', 'maybe', 'no')),
  match_reason         text NOT NULL,
  confidence           text NOT NULL CHECK (confidence IN ('high', 'medium', 'low')),
  evidence_basis       text NOT NULL DEFAULT 'listing_only' CHECK (evidence_basis IN ('website_and_listing', 'listing_only')),
  duplicate_of_lead_id text,
  selected             boolean NOT NULL DEFAULT true,
  excluded             boolean NOT NULL DEFAULT false,
  lead_id              text,
  added_at             timestamptz,
  email                text,
  contactability       jsonb NOT NULL DEFAULT '{}'::jsonb,
  rating               numeric(3, 2),
  display_expires_at   timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, search_id, id),
  FOREIGN KEY (workspace_id, search_id) REFERENCES prospect_searches (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, lead_id) REFERENCES leads (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, duplicate_of_lead_id) REFERENCES leads (workspace_id, id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS prospect_candidates_search_idx ON prospect_candidates (workspace_id, search_id, rank, id);
CREATE INDEX IF NOT EXISTS prospect_candidates_lead_idx ON prospect_candidates (workspace_id, lead_id) WHERE lead_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    ALTER TABLE public.prospect_searches ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.prospect_candidates ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.prospect_searches, public.prospect_candidates FROM anon, authenticated;
  END IF;
END
$$;
