-- order-independent: a new table no other migration touches.
-- Each project's ruleset settings (Settings → Ruleset, engine/ruleset.ts): the choices a user made (shipped rules on
-- or off, own rules, the intuition judge) as JSON, and whether the engine has them. `version` grows with every save;
-- `engine_version` is the version the engine confirmed. `sync_state`: `pending` (not sent yet), `failed` (the last try
-- failed: `sync_error`), `synced`. `synced_build`: the engine build that confirmed it, so another build gets it again.
CREATE TABLE project_rulesets (
  project_id     TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  version        INTEGER NOT NULL,
  choices_json   TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  engine_version INTEGER,
  sync_state     TEXT NOT NULL CHECK (sync_state IN ('pending', 'failed', 'synced')),
  sync_attempts  INTEGER NOT NULL DEFAULT 0,
  sync_error     TEXT,
  sync_tried_at  TEXT,
  synced_build   TEXT
);
CREATE INDEX project_rulesets_sync ON project_rulesets (sync_state);
