-- order-independent: rebuilds findings and adds finding_events/repro_attempts; its 0003 siblings touch hosts, agents, secrets and usage caps only.
-- Findings flow (M1 W2): new statuses (rejected_at_gate, flaky, not_reproduced), the suspect gate's verdict,
-- occurrence counts for duplicates, and per-attempt repro details.
--
-- SQLite can't change a CHECK constraint in place, so `findings` is rebuilt. Its children (finding_events,
-- repro_attempts) are copied aside and recreated first: dropping the parent with foreign keys on would otherwise
-- cascade-delete them. rowids are kept (vec_findings.rowid = findings.rowid).

CREATE TABLE findings_new (
  rowid               INTEGER PRIMARY KEY,  -- = vec_findings.rowid
  id                  TEXT NOT NULL UNIQUE,
  project_id          TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status              TEXT NOT NULL CHECK (status IN ('suspect', 'repro_queued', 'repro_running', 'reproduced', 'confirmed', 'filed',
                        'unconfirmed', 'dropped', 'rejected', 'duplicate', 'known_limit', 'rejected_at_gate', 'flaky', 'not_reproduced')),
  title               TEXT NOT NULL,
  severity            TEXT NOT NULL CHECK (severity IN ('P0', 'P1', 'P2', 'P3')),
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
  repro_rounds        INTEGER NOT NULL DEFAULT 0
);
INSERT INTO findings_new (rowid, id, project_id, status, title, severity, expected, actual, reported_steps, symptom_check, screen_id,
    reported_step_id, reported_session_id, reported_at, dedupe_key, duplicate_of, evidence_json, repro_path_json, issue_json, updated_at)
  SELECT rowid, id, project_id, status, title, severity, expected, actual, reported_steps, symptom_check, screen_id,
    reported_step_id, reported_session_id, reported_at, dedupe_key, duplicate_of, evidence_json, repro_path_json, issue_json, updated_at
  FROM findings;

CREATE TEMP TABLE finding_events_copy AS SELECT * FROM finding_events;
CREATE TEMP TABLE repro_attempts_copy AS SELECT * FROM repro_attempts;
DROP TABLE finding_events;
DROP TABLE repro_attempts;
UPDATE findings SET duplicate_of = NULL;
DROP TABLE findings;
ALTER TABLE findings_new RENAME TO findings;
CREATE INDEX findings_status ON findings (project_id, status, reported_at DESC);
CREATE INDEX findings_dedupe ON findings (project_id, dedupe_key);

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
  outcome           TEXT CHECK (outcome IN ('reproduced', 'not_reproduced', 'path_failed', 'error')),
  failed_at_step    INTEGER,
  vision_check_json TEXT,
  attempt_index     INTEGER,
  mode              TEXT CHECK (mode IN ('replay', 'ai_steps', 'brain')),
  note              TEXT
);
CREATE INDEX repro_attempts_finding ON repro_attempts (finding_id, started_at);
INSERT INTO repro_attempts (id, finding_id, job_id, started_at, ended_at, outcome, failed_at_step, vision_check_json)
  SELECT id, finding_id, job_id, started_at, ended_at, outcome, failed_at_step, vision_check_json FROM repro_attempts_copy;

DROP TABLE finding_events_copy;
DROP TABLE repro_attempts_copy;

-- Last "seen again" bookkeeping lives in issue_json; duplicates point at the original via duplicate_of.
CREATE INDEX findings_duplicate_of ON findings (duplicate_of);
