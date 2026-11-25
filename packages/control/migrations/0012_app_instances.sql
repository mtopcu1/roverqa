-- One app per agent (docs/app-modes.md#one-app-per-agent): the app instance control handed to a job (JobAppInstance
-- JSON, kept after the job ends as a record), and whether a session started on a freshly reset app.
-- An instance is held while its job is active; nothing else stores the lease, so a job that ends frees it.
ALTER TABLE jobs ADD COLUMN app_instance_json TEXT;
CREATE INDEX jobs_app_instance ON jobs (status) WHERE app_instance_json IS NOT NULL;
ALTER TABLE sessions ADD COLUMN started_fresh INTEGER;
ALTER TABLE sessions ADD COLUMN app_reset_at TEXT;
ALTER TABLE sessions ADD COLUMN app_instance_id TEXT;
