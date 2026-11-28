-- Lookups that otherwise scan all history: steps of a run (run metrics, run report), usage of a job (run metrics,
-- usage caps) and findings of a session (run report).
CREATE INDEX IF NOT EXISTS steps_run ON steps (run_id);
CREATE INDEX IF NOT EXISTS usage_job ON usage_records (job_id);
CREATE INDEX IF NOT EXISTS findings_reported_session ON findings (reported_session_id);
