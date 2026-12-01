-- The map, while an engine serves it (engine/map.ts).
--
-- engine_map_state: the last map the engine sent for a project (GET /map/snapshot), as JSON. Control answers its
-- synchronous map reads from it, so a restart serves the map before the engine answers again.
CREATE TABLE engine_map_state (
  project_id  TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  map_version INTEGER NOT NULL,
  state_json  TEXT NOT NULL,
  fetched_at  TEXT NOT NULL
);

-- engine_screens: the screens of engine_map_state, one row each, rewritten with it. Steering's SQL (picks, claims,
-- run metrics, element candidates) joins it where control's own map joins `screens`.
CREATE TABLE engine_screens (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  key_area    TEXT NOT NULL,
  key_kind    TEXT NOT NULL,
  key_overlay TEXT,
  seed_only   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX engine_screens_project ON engine_screens (project_id, key_area);

-- engine_screen_ids:the engine screen each observation is on, as the engine answered when it identified it.
-- Observations stay raw in `observations`; this is the bridge between control's own screen ids (screen_members) and
-- the engine's. A local observation with no row here was not sent to the engine yet (the backfill sends it).
CREATE TABLE engine_screen_ids (
  observation_id TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  screen_id      TEXT NOT NULL,
  recorded_at    TEXT NOT NULL
);
CREATE INDEX engine_screen_ids_screen ON engine_screen_ids (screen_id);
CREATE INDEX engine_screen_ids_project ON engine_screen_ids (project_id, recorded_at);
