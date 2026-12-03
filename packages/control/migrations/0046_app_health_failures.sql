-- App health in control (docs/reference/hosts.md#app-health): what control did about an app instance that failed a
-- check. Both tables are new; nothing that existed is changed.
--
-- One row per time a job was taken off an app instance that failed a check. `n` counts the rows of a job from 1.
-- `app_instance` is where the checks of the instance are kept (app_instance_health). `check_kind` and `detail` name the
-- check that failed, in words for a person. `stream` and `start_frame`: the stream whose start screen was not
-- recognised and the frame it started on; NULL for a check the agent made itself. `accepted` is 1 when the same start
-- screen was seen on the instance before this one: the app changed, not the instance, and the row is no failure.
-- `closed_at`: when control acted on the row (the job went back to the queue, or ended blocked); NULL until then.
CREATE TABLE app_health_failures (
  job_id       TEXT NOT NULL,
  n            INTEGER NOT NULL,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id       TEXT,
  app_instance TEXT NOT NULL,
  check_kind   TEXT NOT NULL CHECK (check_kind IN ('reachable', 'start_screen')),
  detail       TEXT NOT NULL,
  stream       TEXT,
  start_frame  TEXT,
  accepted     INTEGER NOT NULL DEFAULT 0 CHECK (accepted IN (0, 1)),
  at           TEXT NOT NULL,
  closed_at    TEXT,
  PRIMARY KEY (job_id, n)
);
CREATE INDEX app_health_failures_run ON app_health_failures (run_id) WHERE run_id IS NOT NULL;
CREATE UNIQUE INDEX app_health_failures_stream ON app_health_failures (stream) WHERE stream IS NOT NULL;

-- The streams a job made on an instance that failed a check. Nothing of such a stream becomes a lead.
CREATE TABLE discarded_streams (
  stream TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  at     TEXT NOT NULL
);
