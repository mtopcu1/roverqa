-- Why a run was stopped (timeout, manual_stop, usage_cap), kept across restarts: the run's end_reason when its last
-- job ends. NULL = not stopped (it ends 'done' or 'error').
ALTER TABLE runs ADD COLUMN stop_reason TEXT;
