-- 004 scope keys: unit 2.4 has scoped every query, so the legacy single-column primary keys (kept by 002 so unscoped ON CONFLICT
-- clauses kept working) are replaced by (workspace_id, col) primary keys. Two workspaces can now hold the same suppression
-- identifier, DND number, research domain and setting key. Idempotent: a table already keyed on workspace_id is left alone.

DO $$
DECLARE
  spec text[];
  cons text;
BEGIN
  FOREACH spec SLICE 1 IN ARRAY ARRAY[
    ARRAY['suppression', 'identifier'],
    ARRAY['dnd_numbers', 'phone'],
    ARRAY['research_cache', 'domain'],
    ARRAY['settings', 'key']
  ] LOOP
    SELECT c.conname INTO cons
      FROM pg_constraint c
      WHERE c.conrelid = to_regclass('public.' || spec[1]) AND c.contype = 'p'
        AND NOT EXISTS (
          SELECT 1 FROM unnest(c.conkey) k JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k WHERE a.attname = 'workspace_id'
        );
    IF cons IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', spec[1], cons);
      EXECUTE format('ALTER TABLE %I ADD PRIMARY KEY (workspace_id, %I)', spec[1], spec[2]);
    END IF;
    cons := NULL;
  END LOOP;
END $$;

-- the unique indexes from 002 are now redundant (the primary keys cover them)
DROP INDEX IF EXISTS suppression_ws_uq;
DROP INDEX IF EXISTS dnd_numbers_ws_uq;
DROP INDEX IF EXISTS research_cache_ws_uq;
DROP INDEX IF EXISTS settings_ws_uq;
