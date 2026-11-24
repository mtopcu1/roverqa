-- Control core (M1 W1): raw hints that make the derived map fully replayable, plus derived helper tables.
--
-- Replay rule: observations are replayed in arrival order (observations.rowid). Anything that influenced an
-- observation's assignment at arrival time is stored raw here, anchored on observation ids, so a full rebuild makes
-- exactly the same decisions as the incremental path.

-- Raw: what the agent told control about an observation (route prediction, grey-zone vision choice).
CREATE TABLE observation_hints (
  observation_id                     TEXT PRIMARY KEY REFERENCES observations(id) ON DELETE CASCADE,
  -- Canonical observation of the screen the agent's route predicted (anchor, not the derived screen id).
  predicted_anchor_observation_id    TEXT,
  -- Grey-zone vision check: 'candidate' (picked one) or 'none' (none of these). NULL = not run (yet).
  grey_choice                        TEXT CHECK (grey_choice IN ('candidate', 'none')),
  grey_choice_anchor_observation_id  TEXT,
  resolved_at                        TEXT
);

-- Raw: the user's answer on an uncertain pair, anchored on the observation.
CREATE TABLE pair_resolutions (
  observation_id TEXT PRIMARY KEY REFERENCES observations(id) ON DELETE CASCADE,
  project_id     TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  same           INTEGER NOT NULL,
  correction_id  TEXT REFERENCES corrections(id),
  resolved_at    TEXT NOT NULL
);

-- Corrections replay at the position they were made: after the observation with this rowid.
ALTER TABLE corrections ADD COLUMN after_observation_rowid INTEGER NOT NULL DEFAULT 0;

-- Cache of text embeddings that are not observations (flow intents, find_screen queries are not cached).
CREATE TABLE text_embeddings (
  model     TEXT NOT NULL,
  text      TEXT NOT NULL,
  embedding BLOB NOT NULL,
  PRIMARY KEY (model, text)
);

-- Derived: every observation a screen is compared against (its canonical plus canonicals of merged screens).
CREATE TABLE screen_canonicals (
  observation_id TEXT PRIMARY KEY REFERENCES observations(id) ON DELETE CASCADE,
  screen_id      TEXT NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
  derivation_id  TEXT NOT NULL REFERENCES derivations(id)
);
CREATE INDEX screen_canonicals_screen ON screen_canonicals (screen_id);

-- Derived: one edge per step (previous screen → this step's screen). Transitions aggregate these.
CREATE TABLE step_edges (
  step_id        TEXT PRIMARY KEY REFERENCES steps(id) ON DELETE CASCADE,
  project_id     TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id     TEXT NOT NULL,
  from_screen_id TEXT NOT NULL,
  to_screen_id   TEXT NOT NULL,
  action         TEXT NOT NULL,
  action_kind    TEXT NOT NULL,
  started_at     TEXT NOT NULL,
  replay_json    TEXT NOT NULL,
  path_json      TEXT NOT NULL,           -- screens passed through, from → … → to
  derivation_id  TEXT NOT NULL REFERENCES derivations(id)
);
CREATE INDEX step_edges_key ON step_edges (project_id, from_screen_id, action);

-- Dashboard login sessions (cookie value = id).
CREATE TABLE admin_sessions (
  id         TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);
