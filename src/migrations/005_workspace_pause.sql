-- 005 workspace pause: unit 2.6 gives each workspace its own pause switch (the scheduler skips a paused workspace and its
-- inbound first touches wait). Workspace 'default' keeps the in-process PAUSED flag / /admin/pause as before.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS paused boolean NOT NULL DEFAULT false;
