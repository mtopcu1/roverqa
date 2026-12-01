-- Action facts on their way to the engine (engine/facts.ts). Only while an engine is enabled: the hub stores each
-- `action.fact` frame here before it acks it, and the forwarder sends them in order and deletes what the engine took.
-- `stream` is what orders them: the discovery session, or `job#attempt` for a replay's fresh browser; `seq` within it.
CREATE TABLE engine_fact_outbox (
  fact_id     TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  stream      TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  fact_json   TEXT NOT NULL,
  received_at TEXT NOT NULL,
  -- Failed sends of this fact and the last error, for diagnosis. A fact the engine refuses on its own is dropped.
  failures    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT
);
CREATE INDEX engine_fact_outbox_order ON engine_fact_outbox (stream, seq);
CREATE INDEX engine_fact_outbox_received ON engine_fact_outbox (received_at);
