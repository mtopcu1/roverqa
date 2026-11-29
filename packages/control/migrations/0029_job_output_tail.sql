-- The last output of a job's agent container (redacted, at most 4 KB), kept when the container exits: the container
-- is removed afterwards, and control's log may be out of reach or rotated.
ALTER TABLE jobs ADD COLUMN output_tail TEXT;
