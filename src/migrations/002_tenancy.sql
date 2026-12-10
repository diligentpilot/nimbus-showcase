-- 002 tenancy: workspaces + workspace_id on every tenant-owned table. Idempotent on top of any pre-migration database.
-- Existing rows move into the 'default' workspace (leads keep their legacy tenant_id; a non-'default' tenant_id becomes its own workspace).

CREATE TABLE IF NOT EXISTS workspaces (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  slug        text NOT NULL UNIQUE,
  webhook_key text UNIQUE,                       -- path token for /webhooks/w/<key>/...; filled by the app (CSPRNG), never by SQL
  status      text NOT NULL DEFAULT 'active',    -- active | suspended
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO workspaces (id, name, slug) VALUES ('default', 'Default workspace', 'default') ON CONFLICT (id) DO NOTHING;
INSERT INTO workspaces (id, name, slug)
  SELECT DISTINCT tenant_id, tenant_id, tenant_id FROM leads WHERE tenant_id <> 'default' ON CONFLICT DO NOTHING;

-- 1. add the column everywhere (default 'default' keeps legacy single-tenant inserts working)
ALTER TABLE leads            ADD COLUMN IF NOT EXISTS workspace_id text NOT NULL DEFAULT 'default';
ALTER TABLE events           ADD COLUMN IF NOT EXISTS workspace_id text NOT NULL DEFAULT 'default';
ALTER TABLE suppression      ADD COLUMN IF NOT EXISTS workspace_id text NOT NULL DEFAULT 'default';
ALTER TABLE dnd_numbers      ADD COLUMN IF NOT EXISTS workspace_id text NOT NULL DEFAULT 'default';
ALTER TABLE wakeups          ADD COLUMN IF NOT EXISTS workspace_id text NOT NULL DEFAULT 'default';
ALTER TABLE approvals        ADD COLUMN IF NOT EXISTS workspace_id text NOT NULL DEFAULT 'default';
ALTER TABLE bookings         ADD COLUMN IF NOT EXISTS workspace_id text NOT NULL DEFAULT 'default';
ALTER TABLE research_cache   ADD COLUMN IF NOT EXISTS workspace_id text NOT NULL DEFAULT 'default';
ALTER TABLE handoffs         ADD COLUMN IF NOT EXISTS workspace_id text NOT NULL DEFAULT 'default';
ALTER TABLE deferred_sends   ADD COLUMN IF NOT EXISTS workspace_id text NOT NULL DEFAULT 'default';
ALTER TABLE settings         ADD COLUMN IF NOT EXISTS workspace_id text NOT NULL DEFAULT 'default';
ALTER TABLE settings_audit   ADD COLUMN IF NOT EXISTS workspace_id text NOT NULL DEFAULT 'default';
ALTER TABLE settings_audit   ADD COLUMN IF NOT EXISTS actor text;
ALTER TABLE playbook_versions ADD COLUMN IF NOT EXISTS workspace_id text NOT NULL DEFAULT 'default';

-- 2. backfill from the legacy leads.tenant_id, children follow their lead
UPDATE leads SET workspace_id = tenant_id WHERE workspace_id <> tenant_id;
UPDATE events         c SET workspace_id = l.workspace_id FROM leads l WHERE l.id = c.lead_id AND c.workspace_id <> l.workspace_id;
UPDATE wakeups        c SET workspace_id = l.workspace_id FROM leads l WHERE l.id = c.lead_id AND c.workspace_id <> l.workspace_id;
UPDATE approvals      c SET workspace_id = l.workspace_id FROM leads l WHERE l.id = c.lead_id AND c.workspace_id <> l.workspace_id;
UPDATE bookings       c SET workspace_id = l.workspace_id FROM leads l WHERE l.id = c.lead_id AND c.workspace_id <> l.workspace_id;
UPDATE handoffs       c SET workspace_id = l.workspace_id FROM leads l WHERE l.id = c.lead_id AND c.workspace_id <> l.workspace_id;
UPDATE deferred_sends c SET workspace_id = l.workspace_id FROM leads l WHERE l.id = c.lead_id AND c.workspace_id <> l.workspace_id;

-- 3. keys: per-workspace unique indexes. The legacy single-column primary keys stay for now (legacy ON CONFLICT (identifier|phone|domain|key)
-- keeps working until unit 2.4 scopes the queries; that unit then drops the old keys in a new migration).
CREATE UNIQUE INDEX IF NOT EXISTS suppression_ws_uq    ON suppression (workspace_id, identifier);
CREATE UNIQUE INDEX IF NOT EXISTS dnd_numbers_ws_uq    ON dnd_numbers (workspace_id, phone);
CREATE UNIQUE INDEX IF NOT EXISTS research_cache_ws_uq ON research_cache (workspace_id, domain);
CREATE UNIQUE INDEX IF NOT EXISTS settings_ws_uq       ON settings (workspace_id, key);

-- 4. foreign keys. Children reference (workspace_id, lead_id) so a row can never point at another workspace's lead.
ALTER TABLE leads ADD CONSTRAINT leads_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces(id);
ALTER TABLE leads ADD CONSTRAINT leads_ws_id_uq UNIQUE (workspace_id, id);
ALTER TABLE events         ADD CONSTRAINT events_ws_lead_fk   FOREIGN KEY (workspace_id, lead_id) REFERENCES leads (workspace_id, id);
ALTER TABLE wakeups        ADD CONSTRAINT wakeups_ws_lead_fk  FOREIGN KEY (workspace_id, lead_id) REFERENCES leads (workspace_id, id);
ALTER TABLE approvals      ADD CONSTRAINT approvals_ws_lead_fk FOREIGN KEY (workspace_id, lead_id) REFERENCES leads (workspace_id, id);
ALTER TABLE bookings       ADD CONSTRAINT bookings_ws_lead_fk FOREIGN KEY (workspace_id, lead_id) REFERENCES leads (workspace_id, id);
ALTER TABLE handoffs       ADD CONSTRAINT handoffs_ws_lead_fk FOREIGN KEY (workspace_id, lead_id) REFERENCES leads (workspace_id, id);
ALTER TABLE deferred_sends ADD CONSTRAINT deferred_ws_lead_fk FOREIGN KEY (workspace_id, lead_id) REFERENCES leads (workspace_id, id);
ALTER TABLE suppression    ADD CONSTRAINT suppression_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces(id);
ALTER TABLE dnd_numbers    ADD CONSTRAINT dnd_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces(id);
ALTER TABLE research_cache ADD CONSTRAINT research_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces(id);
ALTER TABLE settings       ADD CONSTRAINT settings_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces(id);
ALTER TABLE settings_audit ADD CONSTRAINT settings_audit_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces(id);
ALTER TABLE playbook_versions ADD CONSTRAINT playbook_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces(id);

-- 5. composite indexes (workspace first: every query is scoped)
CREATE INDEX IF NOT EXISTS leads_ws_email_idx   ON leads (workspace_id, lower(email));
CREATE INDEX IF NOT EXISTS leads_ws_phone_idx   ON leads (workspace_id, phone);
CREATE INDEX IF NOT EXISTS leads_ws_status_idx  ON leads (workspace_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS events_ws_lead_idx   ON events (workspace_id, lead_id, ts);
CREATE INDEX IF NOT EXISTS events_ws_kind_idx   ON events (workspace_id, kind, channel, ts);
CREATE INDEX IF NOT EXISTS wakeups_ws_due_idx   ON wakeups (workspace_id, status, run_at);
CREATE INDEX IF NOT EXISTS approvals_ws_idx     ON approvals (workspace_id, status, id);
CREATE INDEX IF NOT EXISTS bookings_ws_lead_idx ON bookings (workspace_id, lead_id);
CREATE INDEX IF NOT EXISTS handoffs_ws_idx      ON handoffs (workspace_id, status, created_at);
CREATE INDEX IF NOT EXISTS deferred_ws_due_idx  ON deferred_sends (workspace_id, status, run_at);
CREATE INDEX IF NOT EXISTS playbook_ws_idx      ON playbook_versions (workspace_id, id DESC);
CREATE INDEX IF NOT EXISTS settings_audit_ws_idx ON settings_audit (workspace_id, id DESC);
