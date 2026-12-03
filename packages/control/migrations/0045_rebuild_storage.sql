-- Storage for the rebuild onto records (docs/reference/engine-contract.md). Everything here is added: no table or
-- column that existed is changed or dropped, and what the older code reads stays as it was.
--
-- - runs.checker: who checks a run. A new row needs one, and it never changes.
-- - jobs.home_area, jobs.outcome_json: the area a job keeps to, and how it ended.
-- - record_streams, stream_records: the agents' records as sent, in the order of their stream.
-- - leads, lead_cursors, lead_checks, lead_plans: leads, plans and verdicts as their checker sent them.
-- - assignments, target_answers: one open assignment per job with its result, and what the checker last said was left.
-- - app_instance_health: the last result of each kind of health check, per app instance.
-- - map_snapshots: the last map a checker sent for a project.

-- ---------------------------------------------------------------------------------------------------------------------
-- Runs and jobs

-- 'engine' or 'builtin'. NULL only on rows from before this column: their checker is not known and stays so.
ALTER TABLE runs ADD COLUMN checker TEXT CHECK (checker IN ('engine', 'builtin'));

-- AFTER, not BEFORE: an upsert of a row that exists runs BEFORE INSERT triggers and no AFTER INSERT ones, so writing
-- an older row again (a status change) is not refused. The abort undoes the insert.
CREATE TRIGGER runs_checker_required AFTER INSERT ON runs WHEN NEW.checker IS NULL
BEGIN
  SELECT RAISE(ABORT, 'a run has a checker: engine or builtin');
END;

CREATE TRIGGER runs_checker_fixed BEFORE UPDATE OF checker ON runs WHEN NEW.checker IS NOT OLD.checker
BEGIN
  SELECT RAISE(ABORT, 'the checker of a run never changes');
END;

-- The area the job was first sent to. Kept so that the targets asked for it later are near the same place.
ALTER TABLE jobs ADD COLUMN home_area TEXT;
-- A JobOutcome, as sent or as control decided it. NULL while the job runs and on older jobs.
ALTER TABLE jobs ADD COLUMN outcome_json TEXT;

-- ---------------------------------------------------------------------------------------------------------------------
-- Records

-- One row per stream. `checker` is the checker of the run the stream belongs to: only streams of an engine run are
-- forwarded. `next_record_no` is the number the next record gets; `state_json` is how far the order check of the
-- stream has come (a StreamState). `forwarded_no` is the last record the engine has taken (-1: none), and the
-- forward_* columns say how the last try went while it has not taken all. `first_acted_at` orders streams of a
-- project among each other, with the stream id. `start_screen_json`: what the engine answered about the screen the
-- stream starts on (a Known), NULL until it answered.
CREATE TABLE record_streams (
  stream            TEXT PRIMARY KEY,
  project_id        TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id            TEXT,
  job_id            TEXT NOT NULL,
  checker           TEXT NOT NULL CHECK (checker IN ('engine', 'builtin')),
  next_record_no    INTEGER NOT NULL DEFAULT 0,
  state_json        TEXT,
  first_acted_at    TEXT,
  forwarded_no      INTEGER NOT NULL DEFAULT -1,
  forward_failures  INTEGER NOT NULL DEFAULT 0,
  forward_error     TEXT,
  forward_tried_at  TEXT,
  start_screen_json TEXT,
  created_at        TEXT NOT NULL
);
CREATE INDEX record_streams_job ON record_streams (job_id);
CREATE INDEX record_streams_waiting ON record_streams (project_id, first_acted_at, stream)
  WHERE checker = 'engine' AND forwarded_no < next_record_no - 1;

-- One row per record, as it was sent (`record_json`, a StreamRecord). `record_no` counts the records of a stream of
-- every type from 0, in the order control received them: it is the order they are forwarded in. `record_id` is the id
-- of an input, act or report and the attempt id of an attempt end; a gap and a rejected record have none. `seq` and
-- `acted_at` are an input's. `problems_json`: what the order check found at this record (StreamProblem[]), NULL when
-- nothing.
CREATE TABLE stream_records (
  stream        TEXT NOT NULL REFERENCES record_streams(stream) ON DELETE CASCADE,
  record_no     INTEGER NOT NULL,
  type          TEXT NOT NULL CHECK (type IN ('input', 'act', 'report', 'attempt_end', 'gap', 'rejected')),
  record_id     TEXT,
  seq           INTEGER,
  acted_at      TEXT,
  record_json   TEXT NOT NULL,
  problems_json TEXT,
  received_at   TEXT NOT NULL,
  PRIMARY KEY (stream, record_no)
);
-- A record with an id is stored once, also when the agent sends it again after a lost acknowledgement.
CREATE UNIQUE INDEX stream_records_id ON stream_records (type, record_id) WHERE record_id IS NOT NULL;

-- ---------------------------------------------------------------------------------------------------------------------
-- Leads, plans and verdicts

-- A lead as its checker sent it (`lead_json`, a LeadV2). `key`, `defect_class`, `oracle`, `screen_id`, `gate` and
-- `gate_reason` are copies of fields of the lead, for filters and grouping; none is computed here. `run_id` and
-- `job_id`: where the input that triggered it came from, when control has that input. `finding_id`: the finding its
-- verdict led to. `status` is where the lead is, and `status_reason` why when there is something to say:
-- - `open`: not checked, or a check could not say (then `status_reason` holds the reason);
-- - `checking`: a check is under way;
-- - `reproduced`, `not_reproduced`, `flaky`: the verdict of its last check, one to one;
-- - `dismissed`: a person set it aside;
-- - `closed`: closed without a check (`status_reason` says why).
CREATE TABLE leads (
  project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  lead_id       TEXT NOT NULL,
  checker       TEXT NOT NULL CHECK (checker IN ('engine', 'builtin')),
  run_id        TEXT,
  job_id        TEXT,
  oracle        TEXT NOT NULL CHECK (oracle IN ('rule', 'history', 'claim')),
  key           TEXT NOT NULL,
  defect_class  TEXT NOT NULL,
  screen_id     TEXT NOT NULL,
  gate          TEXT NOT NULL CHECK (gate IN ('passed', 'held')),
  gate_reason   TEXT,
  lead_json     TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('open', 'checking', 'reproduced', 'not_reproduced', 'flaky', 'dismissed', 'closed')),
  status_reason TEXT,
  finding_id    TEXT REFERENCES findings(id) ON DELETE SET NULL,
  received_at   TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (project_id, lead_id),
  CHECK ((gate = 'held') = (gate_reason IS NOT NULL))
);
CREATE INDEX leads_key ON leads (project_id, key, received_at);
CREATE INDEX leads_status ON leads (project_id, status, received_at);
CREATE INDEX leads_finding ON leads (finding_id) WHERE finding_id IS NOT NULL;

-- Per project and checker, the cursor of the last page of leads read; NULL: from the start.
CREATE TABLE lead_cursors (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  checker    TEXT NOT NULL CHECK (checker IN ('engine', 'builtin')),
  cursor     TEXT,
  polled_at  TEXT NOT NULL,
  PRIMARY KEY (project_id, checker)
);

-- One check of one lead: asked for by lead id, answered with a verdict. `state`: `requested` (no plan yet; `waiting_json`
-- says why when the checker cannot be asked, an Unknown), `running` (a plan is out), `judged` (`verdict_json` holds the
-- Verdict as sent, attempt judgements included, and `verdict` its type) or `stopped`.
CREATE TABLE lead_checks (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  lead_id      TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('requested', 'running', 'judged', 'stopped')),
  waiting_json TEXT,
  verdict      TEXT CHECK (verdict IN ('reproduced', 'not_reproduced', 'flaky', 'could_not_check')),
  verdict_json TEXT,
  requested_at TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  FOREIGN KEY (project_id, lead_id) REFERENCES leads(project_id, lead_id) ON DELETE CASCADE,
  CHECK ((state = 'judged') = (verdict IS NOT NULL)),
  CHECK ((verdict IS NULL) = (verdict_json IS NULL))
);
CREATE INDEX lead_checks_lead ON lead_checks (project_id, lead_id, requested_at);
CREATE INDEX lead_checks_open ON lead_checks (state) WHERE state IN ('requested', 'running');

-- The plans of a check, as sent (`plan_json`, a VerifyPlanV2), and the replay job that runs each. `job_end` is set
-- when that job ended.
CREATE TABLE lead_plans (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  plan_id    TEXT NOT NULL,
  check_id   TEXT NOT NULL REFERENCES lead_checks(id) ON DELETE CASCADE,
  strategy   TEXT NOT NULL,
  plan_json  TEXT NOT NULL,
  job_id     TEXT,
  job_end    TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, plan_id)
);
CREATE INDEX lead_plans_check ON lead_plans (check_id, created_at);
CREATE INDEX lead_plans_job ON lead_plans (job_id) WHERE job_id IS NOT NULL;

-- ---------------------------------------------------------------------------------------------------------------------
-- Assignments

-- One target given to one job (`target_json`, a Target as the checker sent it). `result`: NULL while it is open, then
-- `executed` or `skipped` with the reason code of the skip; `result_json` is the AssignmentResult as the agent sent it.
CREATE TABLE assignments (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id      TEXT,
  job_id      TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  screen_id   TEXT NOT NULL,
  target_json TEXT NOT NULL,
  opened_at   TEXT NOT NULL,
  result      TEXT CHECK (result IN ('executed', 'skipped')),
  reason_code TEXT,
  result_json TEXT,
  result_at   TEXT,
  CHECK ((result IS NULL) = (result_json IS NULL)),
  CHECK (reason_code IS NULL OR result = 'skipped')
);
CREATE INDEX assignments_job ON assignments (job_id, opened_at);
CREATE INDEX assignments_run ON assignments (run_id, opened_at);
-- A job has one open assignment at most.
CREATE UNIQUE INDEX assignments_open ON assignments (job_id) WHERE result IS NULL;

-- What the checker last answered when asked for the targets of a job. `answer`: `targets` (it sent `count` of them),
-- `none_left` (it knows nothing is left) or `unknown` (it cannot say: `unknown_json` holds the Unknown as sent).
CREATE TABLE target_answers (
  job_id       TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id       TEXT,
  answer       TEXT NOT NULL CHECK (answer IN ('targets', 'none_left', 'unknown')),
  count        INTEGER NOT NULL DEFAULT 0,
  unknown_json TEXT,
  asked_at     TEXT NOT NULL,
  CHECK ((answer = 'unknown') = (unknown_json IS NOT NULL)),
  CHECK ((answer = 'targets') = (count > 0))
);
CREATE INDEX target_answers_run ON target_answers (run_id);

-- ---------------------------------------------------------------------------------------------------------------------
-- App health and the map

-- The last check of each kind for an app instance (`health_json`, an AppHealth as sent). `result` is `healthy`,
-- `unhealthy` or `unknown` (the check could not say; the reason is in `health_json`).
CREATE TABLE app_instance_health (
  app_instance TEXT NOT NULL,
  check_kind   TEXT NOT NULL CHECK (check_kind IN ('reachable', 'start_screen')),
  result       TEXT NOT NULL CHECK (result IN ('healthy', 'unhealthy', 'unknown')),
  reporter     TEXT NOT NULL CHECK (reporter IN ('host', 'agent')),
  health_json  TEXT NOT NULL,
  checked_at   TEXT NOT NULL,
  received_at  TEXT NOT NULL,
  PRIMARY KEY (app_instance, check_kind)
);

-- The last map a checker sent for a project (`snapshot_json`, a MapSnapshotV2 as sent).
CREATE TABLE map_snapshots (
  project_id    TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  snapshot_json TEXT NOT NULL,
  fetched_at    TEXT NOT NULL
);
