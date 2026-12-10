-- 017 enrichment (unit 8.1): rich company enrichment runs and provenance-tagged facts.
-- Every row is workspace-scoped, cascades on lead deletion for privacy, and enforces RLS on Supabase.

CREATE TABLE IF NOT EXISTS enrichment_runs (
  workspace_id  text NOT NULL REFERENCES workspaces(id),
  id            text NOT NULL,
  lead_id       text NOT NULL,
  status        text NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'skipped', 'capped')),
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  sources_tried jsonb NOT NULL DEFAULT '[]'::jsonb,
  cost_inr      numeric(12, 4) NOT NULL DEFAULT 0 CHECK (cost_inr >= 0),
  error         text,
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, lead_id) REFERENCES leads (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS enrichment_runs_lead_idx ON enrichment_runs (workspace_id, lead_id, started_at DESC);
CREATE INDEX IF NOT EXISTS enrichment_runs_started_idx ON enrichment_runs (workspace_id, started_at DESC);

CREATE TABLE IF NOT EXISTS enrichment_facts (
  workspace_id text NOT NULL REFERENCES workspaces(id),
  lead_id      text NOT NULL,
  field        text NOT NULL CHECK (length(field) > 0),
  value        jsonb NOT NULL,
  source_url   text NOT NULL CHECK (length(source_url) > 0 AND length(source_url) <= 2048 AND source_url ~* '^https?://'),
  method       text NOT NULL CHECK (length(method) > 0),
  confidence   text NOT NULL CHECK (confidence IN ('high', 'medium', 'low')),
  fetched_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  run_id       text,
  PRIMARY KEY (workspace_id, lead_id, field, source_url),
  FOREIGN KEY (workspace_id, lead_id) REFERENCES leads (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, run_id) REFERENCES enrichment_runs (workspace_id, id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS enrichment_facts_expiry_idx ON enrichment_facts (workspace_id, lead_id, expires_at);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    ALTER TABLE public.enrichment_runs ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.enrichment_facts ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.enrichment_runs, public.enrichment_facts FROM anon, authenticated;
  END IF;
END
$$;
