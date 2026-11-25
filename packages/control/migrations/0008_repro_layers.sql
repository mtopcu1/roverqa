-- Repro cause analysis (docs/findings.md#shortest-repro-path): the analysis of a confirmed finding (winning layer,
-- short and full paths, hypothesis log), the jobs it queued, and its replay attempts kept apart from the
-- confirmation attempts.
ALTER TABLE findings ADD COLUMN repro_analysis_json TEXT;

-- 'confirm': the finding's own repro rounds (Finding.repro_attempts); 'shorten': a candidate path of the analysis.
ALTER TABLE repro_attempts ADD COLUMN purpose TEXT NOT NULL DEFAULT 'confirm';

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
