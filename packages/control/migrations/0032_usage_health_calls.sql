-- Paid health-check calls are usage too (purpose `health_check`): control makes them for itself, so their rows have no
-- project. SQLite can't drop NOT NULL in place, so `usage_records` is rebuilt with `project_id` nullable. Rowids are
-- kept: usage caps read new rows by rowid. The summary indexes also carry `purpose`, so the summary counts health
-- calls from the index alone.

CREATE TABLE usage_records_new (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT REFERENCES projects(id) ON DELETE CASCADE,
  at                 TEXT NOT NULL,
  source             TEXT NOT NULL CHECK (source IN ('brain', 'vision', 'embedder')),
  purpose            TEXT NOT NULL,
  model              TEXT NOT NULL,
  agent_id           TEXT,
  job_id             TEXT,
  session_id         TEXT,
  persona_id         TEXT,
  step_id            TEXT,
  vision_endpoint_id TEXT,
  input_tokens       INTEGER NOT NULL,
  output_tokens      INTEGER NOT NULL,
  cache_read_tokens  INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  image_count        INTEGER NOT NULL,
  duration_ms        INTEGER NOT NULL,
  cost_usd           REAL,
  CHECK (project_id IS NOT NULL OR purpose = 'health_check')
);
INSERT INTO usage_records_new (rowid, id, project_id, at, source, purpose, model, agent_id, job_id, session_id, persona_id,
                               step_id, vision_endpoint_id, input_tokens, output_tokens, cache_read_tokens,
                               cache_write_tokens, image_count, duration_ms, cost_usd)
  SELECT rowid, id, project_id, at, source, purpose, model, agent_id, job_id, session_id, persona_id, step_id,
         vision_endpoint_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, image_count,
         duration_ms, cost_usd
  FROM usage_records;
DROP TABLE usage_records;
ALTER TABLE usage_records_new RENAME TO usage_records;

CREATE INDEX usage_time ON usage_records (project_id, at);
CREATE INDEX usage_persona ON usage_records (persona_id, at);
CREATE INDEX usage_job ON usage_records (job_id);
CREATE INDEX usage_source_time ON usage_records (source, at, image_count);
CREATE INDEX usage_hour ON usage_records
  (substr(at, 1, 13), source, persona_id, at, input_tokens, output_tokens, cache_read_tokens, cost_usd, purpose);
CREATE INDEX usage_project_hour ON usage_records
  (project_id, substr(at, 1, 13), source, persona_id, at, input_tokens, output_tokens, cache_read_tokens, cost_usd, purpose);
