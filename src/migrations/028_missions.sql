-- 028 (unit 14): a mission is a result the owner asked for. The mission holds the goal, the approved people and the plan; its work is
-- done by an ordinary agent (agents.stop_rules.mission names it), so sending rules, replies, pause and spend work as for any agent.
CREATE TABLE IF NOT EXISTS missions (
  workspace_id  text NOT NULL REFERENCES workspaces(id),
  id            text NOT NULL,
  user_id       text NOT NULL,
  name          text NOT NULL,
  outcome       text NOT NULL CHECK (outcome IN ('bookings', 'replies', 'marked')),
  outcome_label text NOT NULL,
  target        int CHECK (target IS NULL OR target > 0),
  deadline      date,
  tz            text NOT NULL,
  audience      text NOT NULL,
  audience_cap  int NOT NULL DEFAULT 0,
  offer         text NOT NULL DEFAULT '',
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'paused', 'ended')),
  ended_reason  text CHECK (ended_reason IS NULL OR ended_reason IN ('target_reached', 'deadline_passed', 'stopped_by_owner')),
  agent_plan    jsonb NOT NULL,                       -- the agent exactly as the owner reviewed it
  estimate      jsonb NOT NULL DEFAULT '{}'::jsonb,
  agent_id      text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  approved_at   timestamptz,
  ended_at      timestamptz,
  PRIMARY KEY (workspace_id, id)
);
CREATE TABLE IF NOT EXISTS mission_people (
  workspace_id text NOT NULL,
  mission_id   text NOT NULL,
  lead_id      text NOT NULL,
  added_at     timestamptz NOT NULL,
  achieved_at  timestamptz,                           -- only for results the owner marks by hand
  PRIMARY KEY (workspace_id, mission_id, lead_id),
  FOREIGN KEY (workspace_id, mission_id) REFERENCES missions (workspace_id, id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS mission_plans (
  workspace_id text NOT NULL,
  mission_id   text NOT NULL,
  version      int NOT NULL,
  plan         jsonb NOT NULL,
  reason       text NOT NULL,
  created_at   timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, mission_id, version),
  FOREIGN KEY (workspace_id, mission_id) REFERENCES missions (workspace_id, id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS mission_board (
  workspace_id text NOT NULL,
  id           bigserial,
  mission_id   text NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('task', 'decision', 'change', 'note')),
  text         text NOT NULL,
  state        text NOT NULL DEFAULT 'done' CHECK (state IN ('open', 'done')),
  created_at   timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, mission_id) REFERENCES missions (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS mission_board_idx ON mission_board (workspace_id, mission_id, id);
