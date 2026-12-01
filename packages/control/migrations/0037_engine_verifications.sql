-- Verifications the engine runs (engine/verification.ts): control's local record, so its calls stay synchronous while
-- the engine is asked in the background.
-- engine_verifications: one row per finding the engine verifies. `state`: `planning` (asking for a plan), `running`
-- (a replay job per strategy round), `done` (the report is in `report_json`), `failed` (`error` says why) or `stopped`.
CREATE TABLE engine_verifications (
  finding_id  TEXT PRIMARY KEY REFERENCES findings(id) ON DELETE CASCADE,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  state       TEXT NOT NULL,
  plan_id     TEXT,
  plan_json   TEXT,
  report_json TEXT,
  error       TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- One replay job per strategy round. `job_end` is set when the job ended; `handled` once the engine was told.
CREATE TABLE engine_verify_jobs (
  job_id     TEXT PRIMARY KEY,
  finding_id TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
  plan_id    TEXT NOT NULL,
  strategy   INTEGER NOT NULL,
  job_end    TEXT,
  handled    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX engine_verify_jobs_finding ON engine_verify_jobs (finding_id);

-- The agents' attempts, as sent, until the engine has them (`sent`).
CREATE TABLE engine_verify_attempts (
  job_id       TEXT NOT NULL REFERENCES engine_verify_jobs(job_id) ON DELETE CASCADE,
  attempt_index INTEGER NOT NULL,
  plan_id      TEXT NOT NULL,
  attempt_json TEXT NOT NULL,
  sent         INTEGER NOT NULL DEFAULT 0,
  received_at  TEXT NOT NULL,
  PRIMARY KEY (job_id, attempt_index)
);
