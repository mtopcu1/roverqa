-- What kind of note control wrote on a job that has not ended (jobs.outcome_summary), so nothing reads the note's
-- text to find out. The column is new; nothing that existed is changed.
--
-- `waiting`: the note says what the queued job waits for (another agent, after one refused it). It is removed when
--   the job is assigned.
-- `stop`: the note is control's own reason for stopping the job (a repro deadline). It is kept when the job ends, with
--   what the agent said added.
-- NULL: every other note (a job that starts again says why), and every job from before this column.
ALTER TABLE jobs ADD COLUMN note_kind TEXT CHECK (note_kind IN ('waiting', 'stop'));
