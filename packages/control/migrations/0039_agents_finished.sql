-- A single-use agent (one job, in a container a host started) whose container is gone: `finished_at` is when control
-- let it go (hosts/hosts.ts finalize). Such agents never come back; they stay for history and are not counted among
-- the fleet's agents. Host agents that already ended get their last heartbeat (or creation) as the moment.
ALTER TABLE agents ADD COLUMN finished_at TEXT;
UPDATE agents SET finished_at = COALESCE(last_heartbeat_at, created_at)
WHERE host_id IS NOT NULL
  AND status = 'offline'
  AND current_job_id IS NULL
  AND id NOT IN (SELECT agent_id FROM host_slots);
