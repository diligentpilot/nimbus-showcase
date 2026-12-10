-- 021 nimbus turn traces (unit 9.3): per-step token/size/latency telemetry (sizes and tool names only, never message text or tool results).
-- 30-day expiry purged on write.

CREATE TABLE IF NOT EXISTS nimbus_turn_traces (
  workspace_id        text NOT NULL REFERENCES workspaces(id),
  id                  text NOT NULL,
  turn_id             text NOT NULL,
  conversation_id     text NOT NULL,
  step_number         int NOT NULL CHECK (step_number >= 1),
  model_name          text NOT NULL,
  input_tokens        int NOT NULL DEFAULT 0,
  output_tokens       int NOT NULL DEFAULT 0,
  cached_tokens       int NOT NULL DEFAULT 0,
  system_prompt_chars int NOT NULL DEFAULT 0,
  tool_schemas_chars  int NOT NULL DEFAULT 0,
  history_chars       int NOT NULL DEFAULT 0,
  tool_results_chars  int NOT NULL DEFAULT 0,
  memory_chars        int NOT NULL DEFAULT 0,
  wall_ms             int NOT NULL DEFAULT 0,
  prompt_cached       boolean NOT NULL DEFAULT false,
  tool_names          jsonb NOT NULL DEFAULT '[]'::jsonb,
  tool_sizes          jsonb NOT NULL DEFAULT '{}'::jsonb,
  retried             boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS nimbus_turn_traces_ws_created_idx ON nimbus_turn_traces (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS nimbus_turn_traces_expiry_idx ON nimbus_turn_traces (workspace_id, expires_at);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    ALTER TABLE public.nimbus_turn_traces ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.nimbus_turn_traces FROM anon, authenticated;
  END IF;
END
$$;
