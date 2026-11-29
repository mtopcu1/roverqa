-- order-independent: adds indexes only; no other migration touches them.
-- The usage summary groups rows by UTC hour in SQL, walking these indexes in hour order (no sort, no table rows):
-- the usage columns it sums and step start times, with and without a project, and finding report times.
CREATE INDEX IF NOT EXISTS usage_hour ON usage_records
  (substr(at, 1, 13), source, persona_id, at, input_tokens, output_tokens, cache_read_tokens, cost_usd);
CREATE INDEX IF NOT EXISTS usage_project_hour ON usage_records
  (project_id, substr(at, 1, 13), source, persona_id, at, input_tokens, output_tokens, cache_read_tokens, cost_usd);
CREATE INDEX IF NOT EXISTS steps_hour ON steps (substr(started_at, 1, 13), started_at);
CREATE INDEX IF NOT EXISTS steps_project_hour ON steps (project_id, substr(started_at, 1, 13), started_at);
CREATE INDEX IF NOT EXISTS findings_reported_at ON findings (reported_at, status);
