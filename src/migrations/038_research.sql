-- 038 research toolkit: saved copies of searches and pages (so the same lookup is not paid for twice) and research tasks
-- (a goal, what the owner approved to spend, running counts, and the list found so far).
-- research_saved is separate from research_cache (the company website brief cache in schema.sql).

CREATE TABLE IF NOT EXISTS research_saved (
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('search', 'page')),
  key          text NOT NULL,
  body         jsonb NOT NULL,
  fetched_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, kind, key)
);

CREATE TABLE IF NOT EXISTS research_tasks (
  workspace_id     text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  id               text NOT NULL,
  goal             text NOT NULL,
  approved_credits numeric NOT NULL DEFAULT 0,
  spent_credits    numeric NOT NULL DEFAULT 0,
  max_searches     int NOT NULL,
  max_pages        int NOT NULL,
  searches         int NOT NULL DEFAULT 0,
  pages            int NOT NULL DEFAULT 0,
  list             jsonb NOT NULL DEFAULT '[]'::jsonb,
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    ALTER TABLE public.research_saved ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.research_saved FROM anon, authenticated;
    ALTER TABLE public.research_tasks ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.research_tasks FROM anon, authenticated;
  END IF;
END
$$;
