-- Screen-id mapping (M2 phase 1). A screen id is a content hash of the observation it was created from
-- (hashId('screen', project, observation), map/state.ts). A merge, a split or a rebuild that picks another canonical
-- observation retires the id, while raw tables keep it: steps.screen_at_capture_json, findings.screen_id and
-- repro_path_json, edge_breaks, shortlists, picks, claims.
--
-- Every id ever issued is the hash of an observation, and observations are raw (never rewritten). So:
-- - screen_id_aliases records old_id → via_observation_id once per observation. Control fills it (SQLite cannot
--   hash): ScreenIds.sync in map/screen-ids.ts, on the first read that misses. That is the backfill for existing data.
-- - screen_id_map resolves an old id to the screen that observation is a member of now (screen_members). It is a
--   view, so it is right after every later rebuild with no rewrite.
--
-- Resolve on read, not a one-off rewrite of the JSON columns: raw tables stay raw (map/engine.ts), and a rewrite
-- would go stale again at the next rebuild.
CREATE TABLE screen_id_aliases (
  old_id             TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  via_observation_id TEXT NOT NULL REFERENCES observations(id) ON DELETE CASCADE
);
CREATE INDEX screen_id_aliases_observation ON screen_id_aliases (via_observation_id);

CREATE VIEW screen_id_map AS
  SELECT a.old_id, m.screen_id AS new_id, a.via_observation_id, a.project_id
    FROM screen_id_aliases a
    JOIN screen_members m ON m.observation_id = a.via_observation_id;

-- A broken edge names its transition by id, a hash of the screen ids of its time. via_step_id is a step that
-- traversed the edge (raw, stable), so the break follows the edge into today's transitions after a rebuild.
ALTER TABLE edge_breaks ADD COLUMN via_step_id TEXT;
UPDATE edge_breaks SET via_step_id = (SELECT t.last_step_id FROM transitions t WHERE t.id = edge_breaks.transition_id);
