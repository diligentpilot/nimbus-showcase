-- 010 Nimbus memory (unit 4.5). Builds on 006 memory_items.
--  user_id    : NULL = shared business memory; set = private to that person (owner preferences).
--  lead_id    : the person a contact note or a watch is about (checked against the same workspace in code).
--  origin     : who wrote it. owner = typed/said by the owner, assistant = saved by Nimbus in a clean turn,
--               unverified = saved by Nimbus in a turn that had read outsider text (lead replies, CSV, web). Unverified items are always shown as data.
--  updated_at : last edit (the Memory panel lets the owner edit an item).
-- Presence for the hybrid opening rule lives on the conversation: last_seen_at = when the owner last opened Home.
ALTER TABLE memory_items ADD COLUMN IF NOT EXISTS user_id text;
ALTER TABLE memory_items ADD COLUMN IF NOT EXISTS lead_id text;
ALTER TABLE memory_items ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'owner';
ALTER TABLE memory_items ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS memory_items_lead_idx ON memory_items (workspace_id, lead_id) WHERE forgotten_at IS NULL AND lead_id IS NOT NULL;
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;
