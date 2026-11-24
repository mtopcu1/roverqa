-- Run metrics (spec §23): the latest snapshot per run, written every few minutes while the run is active and once
-- more (final = 1) when it ends. Derived from steps, picks, findings and usage, so it can be recomputed any time.
CREATE TABLE run_metrics (
  run_id        TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_created_at TEXT NOT NULL,
  computed_at   TEXT NOT NULL,
  final         INTEGER NOT NULL DEFAULT 0,
  metrics_json  TEXT NOT NULL
);
CREATE INDEX run_metrics_project ON run_metrics (project_id, run_created_at);
