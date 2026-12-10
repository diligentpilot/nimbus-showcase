-- 029 (unit 15): what the mission team needs to remember. One search and one review per local day, and board entries that are written once.
ALTER TABLE missions ADD COLUMN IF NOT EXISTS find jsonb;                      -- {query, location}: how to look for more people; null = never search
ALTER TABLE missions ADD COLUMN IF NOT EXISTS find_hold text;                  -- why searching stopped (a fault, nothing new), null = may search
ALTER TABLE missions ADD COLUMN IF NOT EXISTS empty_searches int NOT NULL DEFAULT 0;
ALTER TABLE missions ADD COLUMN IF NOT EXISTS searched_day date;
ALTER TABLE missions ADD COLUMN IF NOT EXISTS reviewed_day date;
ALTER TABLE missions ADD COLUMN IF NOT EXISTS changed_day date;
ALTER TABLE missions ADD COLUMN IF NOT EXISTS last_review jsonb;
ALTER TABLE mission_board ADD COLUMN IF NOT EXISTS once_key text;
CREATE UNIQUE INDEX IF NOT EXISTS mission_board_once ON mission_board (workspace_id, mission_id, once_key) WHERE once_key IS NOT NULL;
