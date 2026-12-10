-- 016 voice integration with Sarvam campaigns (unit 7.1).
-- voice_profiles: which Sarvam voice agent (app) belongs to which workspace. Managed by the operator CLI (`npm run voice`), read-only in the UI.
--   api_key_ref 'platform' = use SARVAM_API_KEY from the server environment; 'own' = a key stored encrypted in api_key_enc
--   (AES-256-GCM, AAD = <workspace>:voice_profile:<name>:api_key). Secrets are never returned by any query helper except the adapter builder.
-- voice_campaigns: one Sarvam campaign per (agent, profile, local day). voice_attempts: one row per queued call (our attempt_ref is sent to
--   Sarvam as the row's user_identifier and comes back in the webhook), so outcomes survive restarts and are idempotent.
CREATE TABLE IF NOT EXISTS voice_profiles (
  workspace_id        text NOT NULL REFERENCES workspaces(id),
  name                text NOT NULL,
  provider            text NOT NULL DEFAULT 'sarvam' CHECK (provider = 'sarvam'),
  app_id              text NOT NULL,
  app_version         int  NOT NULL DEFAULT 1 CHECK (app_version >= 1),
  connection_id       text NOT NULL,
  agent_phone_number  text NOT NULL,
  org_id              text,
  sarvam_workspace_id text,
  api_key_ref         text NOT NULL DEFAULT 'platform' CHECK (api_key_ref IN ('platform', 'own')),
  api_key_enc         text,
  purpose             jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_default          boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, name)
);
CREATE UNIQUE INDEX IF NOT EXISTS voice_profiles_one_default ON voice_profiles (workspace_id) WHERE is_default;

CREATE TABLE IF NOT EXISTS voice_campaigns (
  workspace_id         text NOT NULL REFERENCES workspaces(id),
  id                   text NOT NULL,
  agent_id             text NOT NULL,
  profile_name         text NOT NULL,
  day_key              text NOT NULL,
  sarvam_campaign_id   text NOT NULL,
  status               text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'cancelled', 'ended')),
  rate_per_second      numeric(8, 3) NOT NULL DEFAULT 0.1,
  window_start         timestamptz,
  window_end           timestamptz,
  people               int NOT NULL DEFAULT 0,
  warnings             int NOT NULL DEFAULT 0,
  dry_run              boolean NOT NULL DEFAULT false,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS voice_campaigns_day_uq ON voice_campaigns (workspace_id, agent_id, profile_name, day_key);
CREATE INDEX IF NOT EXISTS voice_campaigns_active_idx ON voice_campaigns (workspace_id, status);

CREATE TABLE IF NOT EXISTS voice_attempts (
  workspace_id       text NOT NULL REFERENCES workspaces(id),
  attempt_ref        text NOT NULL,
  kind               text NOT NULL DEFAULT 'campaign' CHECK (kind IN ('campaign', 'instant')),
  campaign_id        text,
  sarvam_attempt_id  text,
  agent_id           text,
  lead_id            text NOT NULL,
  step_position      int,
  step_id            text,
  profile_name       text NOT NULL DEFAULT '',
  status             text NOT NULL DEFAULT 'staged' CHECK (status IN ('staged', 'queued', 'done')),
  outcome            text,
  warnings           jsonb NOT NULL DEFAULT '[]'::jsonb,
  queued_at          timestamptz,
  ended_at           timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, attempt_ref),
  FOREIGN KEY (workspace_id, lead_id) REFERENCES leads (workspace_id, id)
);
CREATE INDEX IF NOT EXISTS voice_attempts_lead_idx ON voice_attempts (workspace_id, lead_id);
CREATE INDEX IF NOT EXISTS voice_attempts_agent_idx ON voice_attempts (workspace_id, agent_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS voice_attempts_sarvam_uq ON voice_attempts (workspace_id, sarvam_attempt_id) WHERE sarvam_attempt_id IS NOT NULL;

-- A voice step queued with Sarvam: the enrollment waits for the call outcome (webhook) or until awaiting_until (queue time + max wait).
ALTER TABLE agent_enrollments ADD COLUMN IF NOT EXISTS awaiting_attempt text;
ALTER TABLE agent_enrollments ADD COLUMN IF NOT EXISTS awaiting_until timestamptz;
