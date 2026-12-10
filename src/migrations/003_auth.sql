-- 003 accounts, sessions, memberships, invitations, API keys, audit log.
-- Every secret-like value (session id, reset/verify/invite token, API key) is stored as a SHA-256 hash; the raw value is shown once.

CREATE TABLE IF NOT EXISTS users (
  id                text PRIMARY KEY,
  email             text NOT NULL,
  email_norm        text NOT NULL UNIQUE,         -- lower(trim(email))
  name              text,
  email_verified_at timestamptz,
  status            text NOT NULL DEFAULT 'active', -- active | disabled
  failed_logins     int NOT NULL DEFAULT 0,
  locked_until      timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  last_login_at     timestamptz
);

CREATE TABLE IF NOT EXISTS password_credentials (
  user_id    text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  algo       text NOT NULL,                       -- scrypt$N$r$p$salt$hash (parameters travel with the hash)
  hash       text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  id                  text PRIMARY KEY,           -- sha256(token) hex
  user_id             text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id        text REFERENCES workspaces(id) ON DELETE SET NULL, -- active workspace
  csrf_token          text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  last_seen_at        timestamptz NOT NULL DEFAULT now(),
  rotated_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,       -- idle expiry (sliding)
  absolute_expires_at timestamptz NOT NULL,
  revoked_at          timestamptz,
  revoked_reason      text,
  prev_id             text,                       -- previous token hash, valid for a short grace after rotation
  prev_valid_until    timestamptz,
  ip                  text,
  user_agent          text
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);
CREATE INDEX IF NOT EXISTS sessions_prev_idx ON sessions (prev_id);

CREATE TABLE IF NOT EXISTS auth_tokens (
  id         text PRIMARY KEY,                    -- sha256(token) hex
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       text NOT NULL,                       -- verify_email | reset_password
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  meta       jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS auth_tokens_user_idx ON auth_tokens (user_id, kind);

CREATE TABLE IF NOT EXISTS memberships (
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id      text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role         text NOT NULL CHECK (role IN ('owner','admin','member','viewer')),
  invited_by   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX IF NOT EXISTS memberships_user_idx ON memberships (user_id);

CREATE TABLE IF NOT EXISTS invitations (
  id           text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  email_norm   text NOT NULL,
  role         text NOT NULL CHECK (role IN ('admin','member','viewer')),
  token_hash   text NOT NULL UNIQUE,
  invited_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  accepted_at  timestamptz,
  accepted_by  text,
  revoked_at   timestamptz
);
CREATE INDEX IF NOT EXISTS invitations_ws_idx ON invitations (workspace_id, email_norm);

CREATE TABLE IF NOT EXISTS api_keys (
  id           text PRIMARY KEY,                  -- public identifier (the "gtm_<id>_<secret>" middle part)
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name         text NOT NULL,
  key_hash     text NOT NULL,                     -- sha256(secret) hex
  role         text NOT NULL CHECK (role IN ('admin','member','viewer')),
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  expires_at   timestamptz,
  revoked_at   timestamptz
);
CREATE INDEX IF NOT EXISTS api_keys_ws_idx ON api_keys (workspace_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id           bigserial PRIMARY KEY,
  ts           timestamptz NOT NULL DEFAULT now(),
  workspace_id text,                              -- null = platform-level (signup, login)
  actor_type   text NOT NULL,                     -- user | api_key | legacy_admin | system
  actor_id     text,
  action       text NOT NULL,
  target_type  text,
  target_id    text,
  ip           text,
  meta         jsonb NOT NULL DEFAULT '{}'::jsonb -- never holds secrets, tokens or passwords
);
CREATE INDEX IF NOT EXISTS audit_ws_idx ON audit_log (workspace_id, id DESC);
CREATE INDEX IF NOT EXISTS audit_actor_idx ON audit_log (actor_id, id DESC);
