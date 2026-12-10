-- 026 a responder is a normal agent (unit 11.4). Every reply setting now belongs to an agent; the agent holds its name, status,
-- channels and autonomy, and reply_settings keeps only what is particular to answering.

ALTER TABLE agents DROP CONSTRAINT IF EXISTS agents_template_check;
ALTER TABLE agents ADD CONSTRAINT agents_template_check CHECK (template IN ('lead_outreach', 'follow_up', 'reminders', 'custom', 'responder'));
ALTER TABLE agents ADD COLUMN IF NOT EXISTS started_at timestamptz; -- when it last started running
UPDATE agents SET started_at = updated_at WHERE status = 'running' AND started_at IS NULL;

-- the workspace-wide setting becomes a responder agent
INSERT INTO agents (workspace_id, id, name, template, status, autonomy, goal, schedule, channels, allowed_tools, stop_rules, budget_inr_per_day, created_at, updated_at, started_at)
SELECT workspace_id, 'ag_r' || substr(md5(workspace_id || ':' || id), 1, 16), 'Responder', 'responder', CASE WHEN enabled THEN 'running' ELSE 'paused' END, autonomy,
       'Answers people who write in', '{"days":"every_day","from":"00:00","to":"23:59","tz":"Asia/Kolkata"}'::jsonb, channels,
       '["Send WhatsApp","Send email","Read contacts"]'::jsonb, '{"booked":false,"optedOut":true,"replied":false}'::jsonb, 0, created_at, updated_at,
       CASE WHEN enabled THEN updated_at END
  FROM reply_settings WHERE agent_id IS NULL;
UPDATE reply_settings SET agent_id = 'ag_r' || substr(md5(workspace_id || ':' || id), 1, 16) WHERE agent_id IS NULL;

DROP INDEX IF EXISTS reply_settings_front_uq;
ALTER TABLE reply_settings ALTER COLUMN agent_id SET NOT NULL;
ALTER TABLE reply_settings DROP COLUMN IF EXISTS autonomy;
ALTER TABLE reply_settings DROP COLUMN IF EXISTS channels;
