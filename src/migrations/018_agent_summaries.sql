-- 018 agent summaries (unit 8.2): one precomputed row per agent holding everything the Agents list shows, so GET /agents is ONE query
-- instead of ~13 per agent. The row is a cache of facts (counts, timestamps, dated daily buckets), never of time-relative words: "next
-- message in 3 hours", today's numbers and the 24-hour health window are derived at READ time from the stored timestamps and dates.
-- Freshness: database triggers mark a row dirty (dirty_at) whenever something that feeds it changes; the runner loop refreshes dirty
-- rows in batches; API edits refresh inline; a full reconcile runs every 10 minutes; a read that finds a missing, stale or overdue row
-- recomputes it on the spot (src/agents/summaries.ts).
CREATE TABLE IF NOT EXISTS agent_summaries (
  workspace_id        text NOT NULL REFERENCES workspaces(id),
  agent_id            text NOT NULL,
  status              text NOT NULL DEFAULT 'draft',
  tz                  text NOT NULL DEFAULT 'Asia/Kolkata',          -- the zone the dated buckets below are in
  people_in_flow      int  NOT NULL DEFAULT 0,
  people_ever         int  NOT NULL DEFAULT 0,
  steps               jsonb NOT NULL DEFAULT '[]'::jsonb,            -- the steps as the web shows them
  flow                jsonb NOT NULL DEFAULT '[]'::jsonb,            -- flow nodes with the per-step counts
  last_send_at        timestamptz,
  next_enrolled       int,                                           -- null = no "next send" data (agent not running when computed)
  next_waiting        int  NOT NULL DEFAULT 0,                       -- people whose message waits for the owner's approval
  next_at             timestamptz,                                   -- the earliest next_run_at of a person who is not waiting for approval
  next_message_number int,
  next_first_lead     text,
  next_holds          jsonb NOT NULL DEFAULT '[]'::jsonb,            -- structured holds (person, until, reason, rule); text is built at read time
  warnings            jsonb NOT NULL DEFAULT '[]'::jsonb,            -- heads-ups with their timestamps (the 24-hour window is applied at read time)
  errors_at           jsonb NOT NULL DEFAULT '[]'::jsonb,            -- epoch ms of failures in the last 24 hours when computed
  held_at             jsonb NOT NULL DEFAULT '[]'::jsonb,            -- epoch ms of held-back messages in the last 24 hours when computed
  health_score        int,                                           -- as computed; the list recomputes it at read time from errors_at / held_at
  health_note         text,
  spend_days          jsonb NOT NULL DEFAULT '[]'::jsonb,            -- [{day:'YYYY-MM-DD', inr}] in tz
  meetings_days       jsonb NOT NULL DEFAULT '[]'::jsonb,            -- [{day, n}] in tz
  daily               jsonb NOT NULL DEFAULT '[]'::jsonb,            -- 14 x {day, contacted, replied} in tz
  computed_at         timestamptz NOT NULL,
  dirty_at            timestamptz,
  PRIMARY KEY (workspace_id, agent_id),
  FOREIGN KEY (workspace_id, agent_id) REFERENCES agents (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS agent_summaries_dirty_idx ON agent_summaries (workspace_id, dirty_at) WHERE dirty_at IS NOT NULL;

-- Same hardening as 011 / 016: the Supabase Data API must never see this table (no-op on plain Postgres and PGlite).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    ALTER TABLE public.agent_summaries ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON public.agent_summaries FROM anon, authenticated;
  END IF;
END
$$;

-- Indexes the batch queries need (kept to the two that matter; everything else already has one):
--  * sends and calls by the agent tag the runner stamps on them (last send, 14-day buckets, spend)
--  * the low-volume alert kinds by time (failures, held-back messages, heads-ups in the last 24 hours)
--  * enrollments by person (replies, bookings and the dirty-marking trigger look an agent up from a lead)
CREATE INDEX IF NOT EXISTS events_ws_agent_tag_idx ON events (workspace_id, (payload->>'tag'), ts) WHERE kind IN ('message_sent', 'call_placed');
CREATE INDEX IF NOT EXISTS events_ws_alert_ts_idx ON events (workspace_id, ts) WHERE kind IN ('error', 'policy_block', 'policy_warning');
CREATE INDEX IF NOT EXISTS agent_enrollments_lead_idx ON agent_enrollments (workspace_id, lead_id);
CREATE INDEX IF NOT EXISTS agent_enrollments_approval_idx ON agent_enrollments (workspace_id, pending_approval_id) WHERE pending_approval_id IS NOT NULL;

-- ------------------------------------------------------------------------------------------------ dirty marking (triggers)
-- Triggers are the one hook every writer goes through (the engine, the runner, the voice webhooks, Nimbus tools, the API), so nothing
-- that changes an agent's numbers can forget to say so. A trigger only flips dirty_at on an EXISTING row (and only when it is not
-- already dirty), so a burst of events costs one write; the refresher does the real work outside the writer's transaction.

CREATE OR REPLACE FUNCTION agent_summaries_mark(ws text, ids text[]) RETURNS void AS $$
  UPDATE agent_summaries SET dirty_at = clock_timestamp() WHERE workspace_id = ws AND agent_id = ANY(ids) AND dirty_at IS NULL;
$$ LANGUAGE sql;

CREATE OR REPLACE FUNCTION agent_summaries_on_event() RETURNS trigger AS $$
DECLARE ids text[] := ARRAY[]::text[]; v text;
BEGIN
  v := NEW.payload->>'tag';
  IF v LIKE 'agent:%' THEN ids := ids || substr(v, 7); END IF;
  v := NEW.payload->>'agentId';
  IF v IS NOT NULL AND v <> '' THEN ids := ids || v; END IF;
  v := NEW.payload->'action'->>'tag';
  IF v LIKE 'agent:%' THEN ids := ids || substr(v, 7); END IF;
  -- a reply, a booking or an opt-out belongs to every agent the person is enrolled in
  IF NEW.kind IN ('message_received', 'booked', 'dnc') AND NEW.lead_id IS NOT NULL THEN
    ids := ids || ARRAY(SELECT agent_id FROM agent_enrollments WHERE workspace_id = NEW.workspace_id AND lead_id = NEW.lead_id);
  END IF;
  IF cardinality(ids) > 0 THEN PERFORM agent_summaries_mark(NEW.workspace_id, ids); END IF;
  RETURN NULL;
END
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS agent_summaries_event_trg ON events;
CREATE TRIGGER agent_summaries_event_trg AFTER INSERT ON events FOR EACH ROW
  WHEN (NEW.kind IN ('message_sent', 'call_placed', 'call_queued', 'call_ended', 'message_received', 'booked', 'dnc', 'error', 'policy_block', 'policy_warning', 'approval_pending', 'note'))
  EXECUTE FUNCTION agent_summaries_on_event();

CREATE OR REPLACE FUNCTION agent_summaries_on_enrollment() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN PERFORM agent_summaries_mark(OLD.workspace_id, ARRAY[OLD.agent_id]);
  ELSE PERFORM agent_summaries_mark(NEW.workspace_id, ARRAY[NEW.agent_id]); END IF;
  RETURN NULL;
END
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS agent_summaries_enrollment_ins_trg ON agent_enrollments;
CREATE TRIGGER agent_summaries_enrollment_ins_trg AFTER INSERT OR DELETE ON agent_enrollments FOR EACH ROW EXECUTE FUNCTION agent_summaries_on_enrollment();
DROP TRIGGER IF EXISTS agent_summaries_enrollment_upd_trg ON agent_enrollments;
CREATE TRIGGER agent_summaries_enrollment_upd_trg AFTER UPDATE ON agent_enrollments FOR EACH ROW
  WHEN (OLD.state IS DISTINCT FROM NEW.state OR OLD.current_step IS DISTINCT FROM NEW.current_step OR OLD.next_run_at IS DISTINCT FROM NEW.next_run_at
        OR OLD.last_step_at IS DISTINCT FROM NEW.last_step_at OR OLD.pending_approval_id IS DISTINCT FROM NEW.pending_approval_id
        OR OLD.awaiting_attempt IS DISTINCT FROM NEW.awaiting_attempt OR OLD.awaiting_until IS DISTINCT FROM NEW.awaiting_until)
  EXECUTE FUNCTION agent_summaries_on_enrollment();

-- steps edited
CREATE OR REPLACE FUNCTION agent_summaries_on_step() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN PERFORM agent_summaries_mark(OLD.workspace_id, ARRAY[OLD.agent_id]);
  ELSE PERFORM agent_summaries_mark(NEW.workspace_id, ARRAY[NEW.agent_id]); END IF;
  RETURN NULL;
END
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS agent_summaries_step_trg ON agent_steps;
CREATE TRIGGER agent_summaries_step_trg AFTER INSERT OR UPDATE OR DELETE ON agent_steps FOR EACH ROW EXECUTE FUNCTION agent_summaries_on_step();

-- the agent itself: a new agent gets a placeholder row (computed_at at the epoch = "never computed", so any read or the runner fills it);
-- any edit (status, schedule, budget, owner actions such as pause, resume, archive) marks the row dirty
CREATE OR REPLACE FUNCTION agent_summaries_on_agent() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO agent_summaries (workspace_id, agent_id, status, tz, computed_at, dirty_at)
    VALUES (NEW.workspace_id, NEW.id, NEW.status, COALESCE(NEW.schedule->>'tz', 'Asia/Kolkata'), 'epoch', clock_timestamp())
    ON CONFLICT (workspace_id, agent_id) DO NOTHING;
  ELSE PERFORM agent_summaries_mark(NEW.workspace_id, ARRAY[NEW.id]); END IF;
  RETURN NULL;
END
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS agent_summaries_agent_trg ON agents;
CREATE TRIGGER agent_summaries_agent_trg AFTER INSERT OR UPDATE ON agents FOR EACH ROW EXECUTE FUNCTION agent_summaries_on_agent();

-- an approval the owner decides changes "waiting for you" for the person's agent
CREATE OR REPLACE FUNCTION agent_summaries_on_approval() RETURNS trigger AS $$
BEGIN
  PERFORM agent_summaries_mark(NEW.workspace_id, ARRAY(SELECT agent_id FROM agent_enrollments WHERE workspace_id = NEW.workspace_id AND pending_approval_id = NEW.id));
  RETURN NULL;
END
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS agent_summaries_approval_trg ON approvals;
CREATE TRIGGER agent_summaries_approval_trg AFTER UPDATE ON approvals FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION agent_summaries_on_approval();

-- agents that already exist get a placeholder row too (filled by the first reconcile or the first read)
INSERT INTO agent_summaries (workspace_id, agent_id, status, tz, computed_at, dirty_at)
  SELECT workspace_id, id, status, COALESCE(schedule->>'tz', 'Asia/Kolkata'), 'epoch', clock_timestamp() FROM agents
  ON CONFLICT (workspace_id, agent_id) DO NOTHING;
