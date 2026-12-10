CREATE TABLE IF NOT EXISTS leads (
  id          text PRIMARY KEY,
  tenant_id   text NOT NULL DEFAULT 'default',
  name        text NOT NULL,
  company     text,
  email       text,
  phone       text,
  status      text NOT NULL DEFAULT 'NEW',
  consent     text NOT NULL DEFAULT 'cold',
  attrs       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS leads_email_idx ON leads (lower(email));
CREATE INDEX IF NOT EXISTS leads_phone_idx ON leads (phone);

CREATE TABLE IF NOT EXISTS events (
  id         bigserial PRIMARY KEY,
  lead_id    text NOT NULL REFERENCES leads(id),
  ts         timestamptz NOT NULL DEFAULT now(),
  kind       text NOT NULL,
  channel    text,
  direction  text NOT NULL DEFAULT 'system',
  payload    jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS events_lead_idx ON events (lead_id, ts);

-- Global suppression: identifier is a lower-cased email or an E.164 phone.
CREATE TABLE IF NOT EXISTS suppression (
  identifier text PRIMARY KEY,
  kind       text NOT NULL,
  reason     text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Numbers on the national DND registry (scrubbed list), checked before calls and messages.
CREATE TABLE IF NOT EXISTS dnd_numbers (
  phone text PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS wakeups (
  id         bigserial PRIMARY KEY,
  lead_id    text NOT NULL REFERENCES leads(id),
  run_at     timestamptz NOT NULL,
  reason     text,
  status     text NOT NULL DEFAULT 'pending', -- pending | done | cancelled
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE wakeups ADD COLUMN IF NOT EXISTS claimed_at timestamptz;
CREATE INDEX IF NOT EXISTS wakeups_due_idx ON wakeups (status, run_at);

CREATE TABLE IF NOT EXISTS approvals (
  id         bigserial PRIMARY KEY,
  lead_id    text NOT NULL REFERENCES leads(id),
  action     jsonb NOT NULL,
  draft      jsonb,
  status     text NOT NULL DEFAULT 'pending', -- pending | approved | rejected
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz
);

CREATE TABLE IF NOT EXISTS bookings (
  id          bigserial PRIMARY KEY,
  lead_id     text NOT NULL REFERENCES leads(id),
  starts_at   timestamptz,
  source      text,
  raw         jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Company research cache (one brief per company domain, reused for RESEARCH_CACHE_DAYS).
CREATE TABLE IF NOT EXISTS research_cache (
  domain     text PRIMARY KEY,
  brief      jsonb NOT NULL,
  fetched_at timestamptz NOT NULL DEFAULT now()
);

-- Human handoffs ("Needs you"). At most ONE open handoff per lead. While one is open the lead's automation is paused.
CREATE TABLE IF NOT EXISTS handoffs (
  id          bigserial PRIMARY KEY,
  lead_id     text NOT NULL REFERENCES leads(id),
  reason      text,
  summary     text,
  status      text NOT NULL DEFAULT 'open', -- open | resolved
  resolution  text,                         -- resume | booked | closed | dnc
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS handoffs_one_open ON handoffs (lead_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS handoffs_status_idx ON handoffs (status, created_at);

-- Deferred acknowledgements: a reply that policy blocked for now (e.g. outside contact hours) while a human handoff is open or
-- the lead is waiting. Survives restarts; src/engine.ts runDueDeferredSends() sends it when policy allows. Claimed like wakeups.
CREATE TABLE IF NOT EXISTS deferred_sends (
  id            bigserial PRIMARY KEY,
  lead_id       text NOT NULL REFERENCES leads(id),
  channel       text NOT NULL,
  action        jsonb NOT NULL,
  draft         jsonb,
  run_at        timestamptz NOT NULL,
  attempts      int NOT NULL DEFAULT 0,
  status        text NOT NULL DEFAULT 'pending', -- pending | running (claimed) | sent | skipped | gave_up
  reason        text,
  last_event_id bigint NOT NULL DEFAULT 0,        -- newest event id when queued: later outbound on the channel means the person was answered
  claimed_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  done_at       timestamptz
);
CREATE INDEX IF NOT EXISTS deferred_sends_due_idx ON deferred_sends (status, run_at);

-- Editable setup (src/settings/*). Secret values are AES-256-GCM encrypted ("v1:" prefix); the audit table never holds values.
CREATE TABLE IF NOT EXISTS settings (
  key        text PRIMARY KEY,
  value      text NOT NULL,
  is_secret  boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS settings_audit (
  id     bigserial PRIMARY KEY,
  ts     timestamptz NOT NULL DEFAULT now(),
  key    text NOT NULL,
  action text NOT NULL -- set | clear
);
CREATE TABLE IF NOT EXISTS playbook_versions (
  id         bigserial PRIMARY KEY,
  text       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
