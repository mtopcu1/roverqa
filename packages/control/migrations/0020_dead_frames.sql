-- Durable agent frames that failed in control. A row counts the failures of one (agent, seq); past the limit the
-- frame is parked (parked_at set): control acks it, so the frames behind it arrive, and fails its job with the error.
-- A frame that works after failing loses its row.
CREATE TABLE dead_frames (
  agent_id        TEXT NOT NULL,
  seq             INTEGER NOT NULL,
  type            TEXT NOT NULL,
  job_id          TEXT,
  frame_json      TEXT NOT NULL,
  error           TEXT NOT NULL,
  failures        INTEGER NOT NULL,
  first_failed_at TEXT NOT NULL,
  last_failed_at  TEXT NOT NULL,
  parked_at       TEXT,
  PRIMARY KEY (agent_id, seq)
);
