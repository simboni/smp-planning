-- 0048: Daily Journal read-path indexes (docs/journal.md, "Technical notes").
--
-- The journal's suggestions and weekly rollup look up the caller's tasks
-- completed within a local day / week. Until now that was a sequential scan of
-- every task in the workspace on each /journal/today and /journal/week load.
-- The queries compare completed_at with precomputed bounds, so this partial
-- index serves them (and any other "completed between" lookup) under RLS.
CREATE INDEX IF NOT EXISTS tasks_completed_idx
  ON tasks (workspace_id, completed_at)
  WHERE completed_at IS NOT NULL;
