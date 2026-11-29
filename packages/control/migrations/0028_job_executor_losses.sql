-- Times a job lost the container or host running it (a host offline, a container that never started, an agent that
-- restarted without it). Counted apart from job_rejections: losing the executor is not the agent refusing the job.
CREATE TABLE job_executor_losses (
  id         INTEGER PRIMARY KEY,
  job_id     TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  agent_id   TEXT NOT NULL,
  reason     TEXT NOT NULL,
  at         TEXT NOT NULL
);
CREATE INDEX job_executor_losses_job ON job_executor_losses (job_id);
