-- 0047: Daily Journal — an end-of-day check-in for every member.
--
-- The model (docs/journal.md): one entry per person per day in two layers.
--   Shared check-in   what I got done · my focus for tomorrow · blockers,
--                     each with optional links to tasks. Visible to the
--                     workspace (or only to admins and the author's
--                     department heads — journal_settings.visibility).
--   Private layer     mood (1–5) and energy, private unless the author shares
--                     them with their managers; a private note that only the
--                     author ever reads.
-- A blocker stays open until it is resolved and is raised in the inbox of the
-- author's department heads (or the workspace admins when there are none) and
-- of anyone it names. Approved leave and weekends are never "missing" days.
-- Streaks are personal: they are never shown to anyone else.

CREATE TABLE IF NOT EXISTS journal_settings (
  workspace_id   uuid PRIMARY KEY REFERENCES workspaces (id) ON DELETE CASCADE,
  visibility     text NOT NULL DEFAULT 'workspace'
                 CHECK (visibility IN ('workspace', 'managers')),
  -- Local end-of-day reminder, e.g. '16:30', in the workspace's time zone.
  reminder_time  text NOT NULL DEFAULT '16:30'
                 CHECK (reminder_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  reminders      boolean NOT NULL DEFAULT true,
  timezone       text NOT NULL DEFAULT 'Africa/Nairobi',
  -- ISO weekdays people are expected to write (1 = Monday … 7 = Sunday).
  workdays       smallint[] NOT NULL DEFAULT '{1,2,3,4,5}',
  updated_by     uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_at     timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE journal_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE journal_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS journal_settings_tenant ON journal_settings;
CREATE POLICY journal_settings_tenant ON journal_settings
  USING (workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON journal_settings TO stackup_app;

CREATE TABLE IF NOT EXISTS journal_entries (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id       uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  user_id            uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  entry_date         date NOT NULL,
  status             text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted')),
  done               text NOT NULL DEFAULT '',
  plan               text NOT NULL DEFAULT '',
  win                text NOT NULL DEFAULT '',
  blockers           text NOT NULL DEFAULT '',
  blocker_task_id    uuid REFERENCES tasks (id) ON DELETE SET NULL,
  blocker_user_id    uuid REFERENCES users (id) ON DELETE SET NULL,
  blocker_raised_at  timestamptz,
  blocker_resolved_at timestamptz,
  blocker_resolved_by uuid REFERENCES users (id) ON DELETE SET NULL,
  mood               smallint CHECK (mood BETWEEN 1 AND 5),
  energy             text CHECK (energy IN ('low', 'ok', 'high')),
  mood_shared        boolean NOT NULL DEFAULT false,
  private_note       text NOT NULL DEFAULT '',
  posted_at          timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, user_id, entry_date)
);
CREATE INDEX IF NOT EXISTS journal_entries_day_idx
  ON journal_entries (workspace_id, entry_date, status);
CREATE INDEX IF NOT EXISTS journal_entries_user_idx
  ON journal_entries (workspace_id, user_id, entry_date DESC);
CREATE INDEX IF NOT EXISTS journal_entries_open_blockers_idx
  ON journal_entries (workspace_id, entry_date DESC)
  WHERE blocker_raised_at IS NOT NULL AND blocker_resolved_at IS NULL;
ALTER TABLE journal_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE journal_entries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS journal_entries_tenant ON journal_entries;
CREATE POLICY journal_entries_tenant ON journal_entries
  USING (workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON journal_entries TO stackup_app;

-- Tasks an entry points at: done (finished or moved on) or planned (tomorrow's focus).
CREATE TABLE IF NOT EXISTS journal_entry_tasks (
  workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  entry_id     uuid NOT NULL REFERENCES journal_entries (id) ON DELETE CASCADE,
  task_id      uuid NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('done', 'planned')),
  position     int NOT NULL DEFAULT 0,
  PRIMARY KEY (entry_id, task_id, kind)
);
CREATE INDEX IF NOT EXISTS journal_entry_tasks_task_idx
  ON journal_entry_tasks (workspace_id, task_id);
ALTER TABLE journal_entry_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE journal_entry_tasks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS journal_entry_tasks_tenant ON journal_entry_tasks;
CREATE POLICY journal_entry_tasks_tenant ON journal_entry_tasks
  USING (workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON journal_entry_tasks TO stackup_app;

CREATE TABLE IF NOT EXISTS journal_comments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  entry_id     uuid NOT NULL REFERENCES journal_entries (id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  body         text NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS journal_comments_entry_idx
  ON journal_comments (workspace_id, entry_id, created_at);
ALTER TABLE journal_comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE journal_comments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS journal_comments_tenant ON journal_comments;
CREATE POLICY journal_comments_tenant ON journal_comments
  USING (workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON journal_comments TO stackup_app;

CREATE TABLE IF NOT EXISTS journal_reactions (
  workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  entry_id     uuid NOT NULL REFERENCES journal_entries (id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  emoji        text NOT NULL CHECK (emoji IN ('👍', '🎉', '❤️', '💡', '🙌')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (entry_id, user_id, emoji)
);
ALTER TABLE journal_reactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE journal_reactions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS journal_reactions_tenant ON journal_reactions;
CREATE POLICY journal_reactions_tenant ON journal_reactions
  USING (workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON journal_reactions TO stackup_app;

-- One end-of-day reminder per person per day (the inbox surfaces it lazily).
CREATE TABLE IF NOT EXISTS journal_nudges (
  workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  day          date NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id, day)
);
ALTER TABLE journal_nudges ENABLE ROW LEVEL SECURITY;
ALTER TABLE journal_nudges FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS journal_nudges_tenant ON journal_nudges;
CREATE POLICY journal_nudges_tenant ON journal_nudges
  USING (workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON journal_nudges TO stackup_app;
