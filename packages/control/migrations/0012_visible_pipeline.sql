-- Visible pipeline (docs/findings.md#the-queue): the finding status `inconclusive` (no attempt reached the trigger),
-- its reason, the finding priority (queue order), the attempt outcome `inconclusive` with its reason, and the job
-- priority agents take queued jobs by.
--
-- SQLite can't change a CHECK constraint in place, so `findings` and `repro_attempts` are rebuilt the same way as in
-- 0006: children are copied aside and recreated, rowids are kept (vec_findings.rowid = findings.rowid).
-- The columns 0011 added (findings.kind / timing_json, repro_attempts.response_json) are carried over.

CREATE TABLE findings_new (
  rowid               INTEGER PRIMARY KEY,  -- = vec_findings.rowid
  id                  TEXT NOT NULL UNIQUE,
  project_id          TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status              TEXT NOT NULL CHECK (status IN ('suspect', 'repro_queued', 'repro_running', 'reproduced', 'confirmed', 'filed',
                        'unconfirmed', 'dropped', 'rejected', 'duplicate', 'known_limit', 'rejected_at_gate', 'flaky', 'not_reproduced',
                        'inconclusive', 'finished')),
  title               TEXT NOT NULL,
  severity            TEXT NOT NULL CHECK (severity IN ('S1', 'S2', 'S3', 'S4')),
  expected            TEXT NOT NULL,
  actual              TEXT NOT NULL,
  reported_steps      TEXT NOT NULL,
  symptom_check       TEXT NOT NULL,
  screen_id           TEXT,
  reported_step_id    TEXT NOT NULL,
  reported_session_id TEXT NOT NULL REFERENCES sessions(id),
  reported_at         TEXT NOT NULL,
  dedupe_key          TEXT NOT NULL,
  duplicate_of        TEXT REFERENCES findings(id),
  evidence_json       TEXT NOT NULL,
  repro_path_json     TEXT NOT NULL DEFAULT '[]',
  issue_json          TEXT,
  updated_at          TEXT NOT NULL,
  gate_json           TEXT,
  occurrences         INTEGER NOT NULL DEFAULT 1,
  -- Repro rounds so far (each queued repro job = one round); drives the retry/drop policy.
  repro_rounds        INTEGER NOT NULL DEFAULT 0,
  repro_analysis_json TEXT,
  -- Why the finding is `inconclusive` ("couldn't get past sign-in"); null otherwise.
  inconclusive_reason TEXT,
  -- Queue order: higher first; the finding's queued and future jobs carry the same value.
  priority            INTEGER NOT NULL DEFAULT 0,
  kind                TEXT NOT NULL DEFAULT 'bug',
  timing_json         TEXT
);
INSERT INTO findings_new (rowid, id, project_id, status, title, severity, expected, actual, reported_steps, symptom_check, screen_id,
    reported_step_id, reported_session_id, reported_at, dedupe_key, duplicate_of, evidence_json, repro_path_json, issue_json, updated_at,
    gate_json, occurrences, repro_rounds, repro_analysis_json, kind, timing_json)
  SELECT rowid, id, project_id, status, title, severity, expected, actual, reported_steps, symptom_check, screen_id,
    reported_step_id, reported_session_id, reported_at, dedupe_key, duplicate_of, evidence_json, repro_path_json, issue_json, updated_at,
    gate_json, occurrences, repro_rounds, repro_analysis_json, kind, timing_json
  FROM findings;

CREATE TEMP TABLE finding_events_copy AS SELECT * FROM finding_events;
CREATE TEMP TABLE repro_attempts_copy AS SELECT * FROM repro_attempts;
CREATE TEMP TABLE repro_layer_jobs_copy AS SELECT * FROM repro_layer_jobs;
DROP TABLE finding_events;
DROP TABLE repro_attempts;
DROP TABLE repro_layer_jobs;
UPDATE findings SET duplicate_of = NULL;
DROP TABLE findings;
ALTER TABLE findings_new RENAME TO findings;
CREATE INDEX findings_status ON findings (project_id, status, reported_at DESC);
CREATE INDEX findings_dedupe ON findings (project_id, dedupe_key);
CREATE INDEX findings_duplicate_of ON findings (duplicate_of);

CREATE TABLE finding_events (
  id          INTEGER PRIMARY KEY,
  finding_id  TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
  at          TEXT NOT NULL,
  from_status TEXT,
  to_status   TEXT NOT NULL,
  actor       TEXT NOT NULL CHECK (actor IN ('agent', 'control', 'user')),
  note        TEXT
);
CREATE INDEX finding_events_finding ON finding_events (finding_id, at);
INSERT INTO finding_events SELECT * FROM finding_events_copy;

CREATE TABLE repro_attempts (
  id                TEXT PRIMARY KEY,
  finding_id        TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
  job_id            TEXT NOT NULL REFERENCES jobs(id),
  started_at        TEXT NOT NULL,
  ended_at          TEXT,
  outcome           TEXT CHECK (outcome IN ('reproduced', 'not_reproduced', 'inconclusive', 'path_failed', 'error')),
  failed_at_step    INTEGER,
  vision_check_json TEXT,
  attempt_index     INTEGER,
  mode              TEXT CHECK (mode IN ('replay', 'ai_steps', 'brain')),
  note              TEXT,
  -- 'confirm': the finding's own repro rounds (Finding.repro_attempts); 'shorten': a candidate path of the analysis.
  purpose           TEXT NOT NULL DEFAULT 'confirm',
  -- Why the attempt is inconclusive (or broke): "couldn't get past sign-in", "replay broke at step 4: …".
  reason            TEXT,
  response_json     TEXT
);
CREATE INDEX repro_attempts_finding ON repro_attempts (finding_id, started_at);
INSERT INTO repro_attempts (id, finding_id, job_id, started_at, ended_at, outcome, failed_at_step, vision_check_json, attempt_index, mode,
    note, purpose, response_json)
  SELECT id, finding_id, job_id, started_at, ended_at, outcome, failed_at_step, vision_check_json, attempt_index, mode, note, purpose,
    response_json
  FROM repro_attempts_copy;

CREATE TABLE repro_layer_jobs (
  job_id        TEXT PRIMARY KEY,
  finding_id    TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
  -- 'replay': replays one hypothesis's path; 'analysis': asks the brain for candidates (request_json).
  kind          TEXT NOT NULL,
  layer         TEXT NOT NULL,
  hypothesis_id TEXT,
  request_json  TEXT,
  -- Set once the job's outcome was taken (analysis answer or replay verdict), so late events are ignored.
  done          INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL
);
CREATE INDEX repro_layer_jobs_finding ON repro_layer_jobs (finding_id);
INSERT INTO repro_layer_jobs (job_id, finding_id, kind, layer, hypothesis_id, request_json, done, created_at)
  SELECT job_id, finding_id, kind, layer, hypothesis_id, request_json, done, created_at FROM repro_layer_jobs_copy;

DROP TABLE finding_events_copy;
DROP TABLE repro_attempts_copy;
DROP TABLE repro_layer_jobs_copy;

-- Queue order of jobs: agents take the highest priority first, then the oldest (Job.priority).
ALTER TABLE jobs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
DROP INDEX jobs_queue;
CREATE INDEX jobs_queue ON jobs (status, priority DESC, created_at, id);
