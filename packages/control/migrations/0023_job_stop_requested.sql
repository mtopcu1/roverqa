-- When control sent job.stop: a job still `stopping` stop_grace_ms + 2 min later fails (the agent never confirmed).
ALTER TABLE jobs ADD COLUMN stop_requested_at TEXT;
