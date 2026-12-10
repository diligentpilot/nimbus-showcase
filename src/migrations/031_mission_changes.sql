-- 031 (unit 17): every change the mission team makes to its messages, so it can be tried, judged and undone.
CREATE TABLE IF NOT EXISTS mission_changes (
  workspace_id text NOT NULL,
  id           bigserial,
  mission_id   text NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('wording', 'timing')),
  step_id      text NOT NULL,
  step_no      int NOT NULL,
  before       jsonb NOT NULL,   -- {body, delayMinutes, timing}
  after        jsonb NOT NULL,
  state        text NOT NULL CHECK (state IN ('trying', 'kept', 'reverted', 'applied', 'undone')),
  reason       text NOT NULL,
  result       text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL,
  decided_at   timestamptz,
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, mission_id) REFERENCES missions (workspace_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS mission_changes_one_trial ON mission_changes (workspace_id, mission_id) WHERE state = 'trying';
