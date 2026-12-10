-- 022 calls view (unit 9.2): call duration, answered flag, transcript on voice_attempts,
-- cascade delete when a lead is deleted, and composite indexes for fast 100k+ lists.

ALTER TABLE voice_attempts ADD COLUMN IF NOT EXISTS duration_sec int;
ALTER TABLE voice_attempts ADD COLUMN IF NOT EXISTS answered boolean;
ALTER TABLE voice_attempts ADD COLUMN IF NOT EXISTS transcript text;

ALTER TABLE voice_attempts DROP CONSTRAINT IF EXISTS voice_attempts_workspace_id_lead_id_fkey;
ALTER TABLE voice_attempts ADD CONSTRAINT voice_attempts_workspace_id_lead_id_fkey
  FOREIGN KEY (workspace_id, lead_id) REFERENCES leads (workspace_id, id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS voice_attempts_ws_created_idx ON voice_attempts (workspace_id, created_at DESC, attempt_ref DESC);
CREATE INDEX IF NOT EXISTS voice_attempts_ws_agent_created_idx ON voice_attempts (workspace_id, agent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS voice_attempts_ws_outcome_idx ON voice_attempts (workspace_id, outcome);

-- Calls made before this migration: copy length, answered and transcript from the call_ended history, so old calls are not shown empty.
UPDATE voice_attempts v SET
  duration_sec = CASE WHEN e.payload->>'durationSec' ~ '^[0-9]+([.][0-9]+)?$' THEN round((e.payload->>'durationSec')::numeric)::int ELSE v.duration_sec END,
  answered     = CASE WHEN e.payload->>'answered' IN ('true', 'false') THEN (e.payload->>'answered')::boolean ELSE v.answered END,
  transcript   = coalesce(nullif(e.payload->>'transcript', ''), v.transcript)
FROM events e
WHERE e.workspace_id = v.workspace_id AND e.lead_id = v.lead_id AND e.kind = 'call_ended' AND e.payload->>'attemptRef' = v.attempt_ref
  AND v.duration_sec IS NULL AND v.transcript IS NULL;
