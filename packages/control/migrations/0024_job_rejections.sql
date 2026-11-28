-- Agents that rejected a job (not "agent paused"): the job isn't offered to them again, also after a restart, and it
-- fails once enough different agents rejected it.
CREATE TABLE job_rejections (
  job_id     TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  agent_id   TEXT NOT NULL,
  reason     TEXT NOT NULL,
  at         TEXT NOT NULL,
  PRIMARY KEY (job_id, agent_id)
);
