-- 023 credits (unit 10.1): metering only. Every billable action leaves one priced usage record per workspace; nothing is blocked.
-- Credits are stored as integer millicredits (1 credit = 1000 millicredits = Rs 0.10 of estimated cost).
-- No message text, phone numbers or email addresses are stored here. lead_id and agent_id are plain values (no cascade): billing
-- history survives the deletion of a person or an agent.

-- Platform table. Rows are never updated: a price change is a new row with a later effective_from.
CREATE TABLE IF NOT EXISTS credit_rates (
  id                    text PRIMARY KEY,
  rate_card             text NOT NULL DEFAULT 'standard',
  sku                   text NOT NULL,
  mode                  text NOT NULL CHECK (mode IN ('per_unit', 'cost_plus')),
  millicredits_per_unit numeric(18, 6),
  multiplier            numeric(8, 4),
  fx_inr_per_usd        numeric(10, 4),
  effective_from        timestamptz NOT NULL DEFAULT now(),
  CHECK ((mode = 'per_unit' AND millicredits_per_unit IS NOT NULL) OR (mode = 'cost_plus' AND multiplier IS NOT NULL AND fx_inr_per_usd IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS credit_rates_lookup_idx ON credit_rates (rate_card, sku, effective_from DESC);

-- Starting rates: UNVERIFIED estimates, to be corrected against real provider bills.
INSERT INTO credit_rates (id, sku, mode, millicredits_per_unit, multiplier, fx_inr_per_usd, effective_from) VALUES
  ('rate_email_send_1',       'email.send',       'per_unit',  2000,        NULL, NULL, '2000-01-01T00:00:00Z'),
  ('rate_whatsapp_cloud_1',   'whatsapp.cloud',   'per_unit', 10000,        NULL, NULL, '2000-01-01T00:00:00Z'),
  ('rate_whatsapp_linked_1',  'whatsapp.linked',  'per_unit',  1000,        NULL, NULL, '2000-01-01T00:00:00Z'),
  ('rate_voice_call_1',       'voice.call',       'per_unit',   833.333333, NULL, NULL, '2000-01-01T00:00:00Z'),
  ('rate_search_places_1',    'search.places',    'per_unit', 30000,        NULL, NULL, '2000-01-01T00:00:00Z'),
  ('rate_search_relevance_1', 'search.relevance', 'per_unit',   500,        NULL, NULL, '2000-01-01T00:00:00Z'),
  ('rate_enrich_website_1',   'enrich.website',   'per_unit',  1000,        NULL, NULL, '2000-01-01T00:00:00Z'),
  ('rate_enrich_grounded_1',  'enrich.grounded',  'per_unit', 30000,        NULL, NULL, '2000-01-01T00:00:00Z'),
  ('rate_ai_llm_1',           'ai.llm',           'cost_plus', NULL,        1.1,  90,   '2000-01-01T00:00:00Z')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS usage_events (
  workspace_id       text NOT NULL REFERENCES workspaces(id),
  id                 text NOT NULL,
  sku                text NOT NULL,
  quantity           numeric(18, 4) NOT NULL CHECK (quantity >= 0),
  unit               text NOT NULL,
  payer              text NOT NULL CHECK (payer IN ('platform', 'customer', 'internal')),
  provider           text,
  estimated_cost_inr numeric(14, 6) NOT NULL DEFAULT 0,
  millicredits       bigint NOT NULL DEFAULT 0 CHECK (millicredits >= 0),
  rate_id            text REFERENCES credit_rates(id),
  source_type        text NOT NULL,
  source_ref         text NOT NULL,
  agent_id           text,
  lead_id            text,
  meta               jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, sku, source_type, source_ref)
);
CREATE INDEX IF NOT EXISTS usage_events_time_idx ON usage_events (workspace_id, occurred_at);
CREATE INDEX IF NOT EXISTS usage_events_source_idx ON usage_events (workspace_id, source_type, source_ref);

CREATE TABLE IF NOT EXISTS credit_grants (
  workspace_id text NOT NULL REFERENCES workspaces(id),
  id           text NOT NULL,
  source       text NOT NULL CHECK (source IN ('manual', 'trial', 'plan', 'topup')),
  millicredits bigint NOT NULL CHECK (millicredits > 0),
  expires_at   timestamptz,
  external_ref text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS credit_grants_external_idx ON credit_grants (workspace_id, external_ref) WHERE external_ref IS NOT NULL;

-- Append-only: corrections are new rows.
CREATE TABLE IF NOT EXISTS credit_ledger (
  workspace_id   text NOT NULL REFERENCES workspaces(id),
  id             text NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('grant', 'charge', 'refund', 'adjust', 'expire', 'reserve', 'release')),
  millicredits   bigint NOT NULL,
  grant_id       text,
  usage_event_id text,
  reason         text NOT NULL DEFAULT '',
  actor          text NOT NULL DEFAULT 'system',
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX IF NOT EXISTS credit_ledger_time_idx ON credit_ledger (workspace_id, created_at);

CREATE TABLE IF NOT EXISTS credit_usage_daily (
  workspace_id       text NOT NULL REFERENCES workspaces(id),
  day                date NOT NULL,
  sku                text NOT NULL,
  payer              text NOT NULL,
  quantity           numeric(18, 4) NOT NULL DEFAULT 0,
  estimated_cost_inr numeric(14, 6) NOT NULL DEFAULT 0,
  millicredits       bigint NOT NULL DEFAULT 0,
  events             int NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, day, sku, payer)
);

ALTER TABLE assistant_incidents DROP CONSTRAINT IF EXISTS assistant_incidents_kind_check;
ALTER TABLE assistant_incidents ADD CONSTRAINT assistant_incidents_kind_check CHECK (kind IN ('aborted', 'empty_answer', 'loop', 'max_steps', 'provider_error', 'tool_error', 'capability_gap', 'owner_unhappy', 'canary_failed', 'metering_failed'));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    ALTER TABLE public.credit_rates ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.usage_events ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.credit_grants ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.credit_ledger ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.credit_usage_daily ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.credit_rates, public.usage_events, public.credit_grants, public.credit_ledger, public.credit_usage_daily FROM anon, authenticated;
  END IF;
END
$$;
