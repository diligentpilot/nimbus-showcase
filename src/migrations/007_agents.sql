-- 007 agents as saved configuration (unit 3.2): an agent is a named set of steps, a schedule window, stop rules and a daily budget,
-- run by a plain step runner (src/agents/runner.ts). Every table is tenant-owned with composite (workspace_id, ...) keys, so a row can
-- never point at another workspace's agent or lead.
CREATE TABLE IF NOT EXISTS agents (
  workspace_id       text NOT NULL REFERENCES workspaces(id),
  id                 text NOT NULL,
  name               text NOT NULL,
  template           text NOT NULL DEFAULT 'custom' CHECK (template IN ('lead_outreach', 'follow_up', 'reminders', 'custom')),
  status             text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'paused')),
  autonomy           text NOT NULL DEFAULT 'asks_first' CHECK (autonomy IN ('asks_first', 'acts_alone')),
  goal               text NOT NULL DEFAULT '',
  schedule           jsonb NOT NULL DEFAULT '{"days":"every_day","from":"10:00","to":"18:00","tz":"Asia/Kolkata"}'::jsonb,
  channels           jsonb NOT NULL DEFAULT '[]'::jsonb,
  allowed_tools      jsonb NOT NULL DEFAULT '[]'::jsonb,
  stop_rules         jsonb NOT NULL DEFAULT '{"booked":true,"optedOut":true,"replied":false}'::jsonb,
  budget_inr_per_day numeric(12, 2) NOT NULL DEFAULT 500 CHECK (budget_inr_per_day >= 0),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX IF NOT EXISTS agents_running_idx ON agents (workspace_id, status);

CREATE TABLE IF NOT EXISTS agent_steps (
  workspace_id  text NOT NULL,
  agent_id      text NOT NULL,
  position      int  NOT NULL CHECK (position >= 0),
  step_id       text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('message', 'email', 'call', 'wait', 'condition')),
  channel       text CHECK (channel IN ('whatsapp', 'email', 'voice')),
  body          text NOT NULL DEFAULT '',   -- the step's instruction in plain words; also the message template when no LLM writer is configured
  subject       text,
  timing        text NOT NULL DEFAULT '',   -- the label shown in the UI ("Day 3")
  delay_minutes int  NOT NULL DEFAULT 0 CHECK (delay_minutes >= 0), -- wait after the previous step finished before this one runs
  PRIMARY KEY (workspace_id, agent_id, position),
  FOREIGN KEY (workspace_id, agent_id) REFERENCES agents (workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_enrollments (
  workspace_id         text NOT NULL,
  agent_id             text NOT NULL,
  lead_id              text NOT NULL,
  current_step         int  NOT NULL DEFAULT 0,
  state                text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'done', 'stopped')),
  stop_reason          text CHECK (stop_reason IN ('booked', 'opted_out', 'replied', 'manual', 'budget')),
  next_run_at          timestamptz,
  attempts             int  NOT NULL DEFAULT 0,
  pending_approval_id  bigint,              -- an "asks first" message waiting for the owner; the enrollment holds until it is decided
  enrolled_at          timestamptz NOT NULL DEFAULT now(),
  last_step_at         timestamptz,
  updated_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, agent_id, lead_id),
  FOREIGN KEY (workspace_id, agent_id) REFERENCES agents (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, lead_id) REFERENCES leads (workspace_id, id)
);
-- a person belongs to one agent at a time (ever): the runner never enrolls the same lead twice
CREATE UNIQUE INDEX IF NOT EXISTS agent_enrollments_lead_uq ON agent_enrollments (workspace_id, lead_id);
CREATE INDEX IF NOT EXISTS agent_enrollments_due_idx ON agent_enrollments (workspace_id, agent_id, state, next_run_at);
