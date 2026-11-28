-- Observations by session: run and job steering metrics count the screens a run's sessions visited.
CREATE INDEX IF NOT EXISTS observations_session ON observations (session_id);
