-- Typed infrastructure errors (docs/reference/infra-errors.md): a model service that refused or didn't answer.
-- - jobs: the status `blocked` and the refusal (`infra_error_json`, an InfraError).
-- - runs: the end reason `infra_error` and the queue hold (`queue_hold_json`, a RunQueueHold).
-- - steps: the result status `infra_error`.
-- - repro_attempts: the outcome `infra_error` and the refusal (`infra_error_json`).
--
-- SQLite can't change a CHECK constraint in place, so each table is rebuilt: create the new table, copy, drop the old
-- one, rename. The runner turns foreign keys off around a migration and checks them before the commit
-- (src/db/migrate.ts); child tables keep pointing at the table by name, so they point at the new one after the rename.

CREATE TABLE runs_new (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status          TEXT NOT NULL CHECK (status IN ('queued', 'running', 'paused', 'stopping', 'completed', 'failed', 'cancelled')),
  fleet_json      TEXT NOT NULL,
  build_id        TEXT,
  changelog       TEXT,
  created_at      TEXT NOT NULL,
  started_at      TEXT,
  ended_at        TEXT,
  end_reason      TEXT CHECK (end_reason IN ('done', 'timeout', 'manual_stop', 'usage_cap', 'error', 'infra_error')),
  report_json     TEXT,
  file_issues     INTEGER,
  stop_reason     TEXT,
  -- RunQueueHold: the run's queue is held after a budget or auth refusal; null when not held.
  queue_hold_json TEXT
);
INSERT INTO runs_new (id, project_id, status, fleet_json, build_id, changelog, created_at, started_at, ended_at, end_reason,
    report_json, file_issues, stop_reason)
  SELECT id, project_id, status, fleet_json, build_id, changelog, created_at, started_at, ended_at, end_reason,
    report_json, file_issues, stop_reason
  FROM runs;
DROP TABLE runs;
ALTER TABLE runs_new RENAME TO runs;
CREATE INDEX runs_project ON runs (project_id, created_at DESC);

CREATE TABLE jobs_new (
  id                TEXT PRIMARY KEY,
  project_id        TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id            TEXT REFERENCES runs(id) ON DELETE CASCADE,
  kind              TEXT NOT NULL CHECK (kind IN ('mission', 'discovery', 'repro')),
  persona_id        TEXT NOT NULL,
  mode_json         TEXT,
  finding_id        TEXT,
  agent_id          TEXT REFERENCES agents(id),
  status            TEXT NOT NULL CHECK (status IN ('queued', 'assigned', 'starting', 'running', 'paused', 'stopping', 'completed',
                      'failed', 'cancelled', 'blocked')),
  created_at        TEXT NOT NULL,
  started_at        TEXT,
  ended_at          TEXT,
  outcome_summary   TEXT,
  app_instance_json TEXT,
  priority          INTEGER NOT NULL DEFAULT 0,
  stop_requested_at TEXT,
  output_tail       TEXT,
  -- InfraError: why a `blocked` job could not go on; null otherwise.
  infra_error_json  TEXT
);
INSERT INTO jobs_new (id, project_id, run_id, kind, persona_id, mode_json, finding_id, agent_id, status, created_at, started_at,
    ended_at, outcome_summary, app_instance_json, priority, stop_requested_at, output_tail)
  SELECT id, project_id, run_id, kind, persona_id, mode_json, finding_id, agent_id, status, created_at, started_at,
    ended_at, outcome_summary, app_instance_json, priority, stop_requested_at, output_tail
  FROM jobs;
DROP TABLE jobs;
ALTER TABLE jobs_new RENAME TO jobs;
CREATE INDEX jobs_run ON jobs (run_id);
CREATE INDEX jobs_queue ON jobs (status, priority DESC, created_at, id);
CREATE INDEX jobs_app_instance ON jobs (status) WHERE app_instance_json IS NOT NULL;

CREATE TABLE steps_new (
  id                     TEXT PRIMARY KEY,
  project_id             TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id                 TEXT REFERENCES runs(id) ON DELETE CASCADE,
  job_id                 TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  session_id             TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq                    INTEGER NOT NULL,
  tool                   TEXT NOT NULL,
  instruction            TEXT,              -- credential references only, never values
  brain_thought          TEXT,
  started_at             TEXT NOT NULL,
  ended_at               TEXT NOT NULL,
  timings_json           TEXT NOT NULL,
  substeps_json          TEXT NOT NULL,     -- SubStep[]: Midscene plan/locate/action with coords, typed text, shots
  screenshot_before_json TEXT,
  screenshot_after_json  TEXT NOT NULL,
  observation_ids_json   TEXT NOT NULL,
  screen_at_capture_json TEXT NOT NULL,
  result_status          TEXT NOT NULL CHECK (result_status IN ('ok', 'failed', 'partial', 'infra_error')),
  result_json            TEXT NOT NULL,
  vision_tokens_json     TEXT NOT NULL,
  UNIQUE (session_id, seq)
);
INSERT INTO steps_new SELECT * FROM steps;
DROP TABLE steps;
ALTER TABLE steps_new RENAME TO steps;
CREATE INDEX steps_run ON steps (run_id);
CREATE INDEX steps_hour ON steps (substr(started_at, 1, 13), started_at);
CREATE INDEX steps_project_hour ON steps (project_id, substr(started_at, 1, 13), started_at);

CREATE TABLE repro_attempts_new (
  id                TEXT PRIMARY KEY,
  finding_id        TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
  job_id            TEXT NOT NULL REFERENCES jobs(id),
  started_at        TEXT NOT NULL,
  ended_at          TEXT,
  outcome           TEXT CHECK (outcome IN ('reproduced', 'not_reproduced', 'inconclusive', 'path_failed', 'error', 'infra_error')),
  failed_at_step    INTEGER,
  vision_check_json TEXT,
  attempt_index     INTEGER,
  mode              TEXT CHECK (mode IN ('replay', 'ai_steps', 'brain')),
  note              TEXT,
  -- 'confirm': the finding's own repro rounds (Finding.repro_attempts); 'shorten': a candidate path of the analysis.
  purpose           TEXT NOT NULL DEFAULT 'confirm',
  -- Why the attempt is inconclusive (or broke): "couldn't get past sign-in", "replay broke at step 4: …".
  reason            TEXT,
  response_json     TEXT,
  -- InfraError: the refusal an `infra_error` attempt hit; null otherwise.
  infra_error_json  TEXT
);
INSERT INTO repro_attempts_new (id, finding_id, job_id, started_at, ended_at, outcome, failed_at_step, vision_check_json,
    attempt_index, mode, note, purpose, reason, response_json)
  SELECT id, finding_id, job_id, started_at, ended_at, outcome, failed_at_step, vision_check_json,
    attempt_index, mode, note, purpose, reason, response_json
  FROM repro_attempts;
DROP TABLE repro_attempts;
ALTER TABLE repro_attempts_new RENAME TO repro_attempts;
CREATE INDEX repro_attempts_finding ON repro_attempts (finding_id, started_at);
