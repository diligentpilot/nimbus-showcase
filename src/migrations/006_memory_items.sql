-- 006 memory items: what the home agent remembers for a workspace (facts, preferences, per-contact notes, watches).
-- Forgetting is a soft delete (forgotten_at): forgotten items are never returned or used again.
CREATE TABLE IF NOT EXISTS memory_items (
  workspace_id text NOT NULL REFERENCES workspaces(id),
  id           text NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('fact', 'preference', 'contact_note', 'watch')),
  text         text NOT NULL,
  source       text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now(),
  forgotten_at timestamptz,
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX IF NOT EXISTS memory_items_live_idx ON memory_items (workspace_id, created_at) WHERE forgotten_at IS NULL;
