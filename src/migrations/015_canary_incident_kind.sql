-- 015 (unit 6.11): the production canary records a `canary_failed` incident when its hourly check of the real tools and runner fails.
ALTER TABLE assistant_incidents DROP CONSTRAINT IF EXISTS assistant_incidents_kind_check;
ALTER TABLE assistant_incidents ADD CONSTRAINT assistant_incidents_kind_check CHECK (kind IN ('aborted', 'empty_answer', 'loop', 'max_steps', 'provider_error', 'tool_error', 'capability_gap', 'owner_unhappy', 'canary_failed'));
