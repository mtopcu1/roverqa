-- Steering (spec §21): raw records the frontier is computed from. Element candidates themselves are derived on the
-- fly from observations' descriptions (recomputable); only what the agent did and chose is stored here.

-- Raw: what trying or hovering an element did. Anchored on observation ids (screen ids are derived, decision M5).
CREATE TABLE element_outcomes (
  id                TEXT PRIMARY KEY,
  project_id        TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  job_id            TEXT NOT NULL,
  session_id        TEXT NOT NULL,
  step_id           TEXT,
  observation_id    TEXT NOT NULL,
  to_observation_id TEXT,
  element_key       TEXT NOT NULL,          -- normalised type|label (rows/cards: type|region)
  label             TEXT NOT NULL,
  type              TEXT NOT NULL,
  region            TEXT,
  probe             TEXT NOT NULL CHECK (probe IN ('act', 'hover')),
  outcome           TEXT NOT NULL,
  confidence_after  TEXT,
  at                TEXT NOT NULL
);
CREATE INDEX element_outcomes_obs ON element_outcomes (observation_id);
CREATE INDEX element_outcomes_project ON element_outcomes (project_id, at);

-- Raw: a known route edge that led somewhere else during replay. Transition ids are content hashes (decision C4).
CREATE TABLE edge_breaks (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  job_id             TEXT NOT NULL,
  session_id         TEXT NOT NULL,
  step_id            TEXT NOT NULL,
  transition_id      TEXT NOT NULL,
  expected_screen_id TEXT NOT NULL,
  actual_screen_id   TEXT,
  observation_id     TEXT,
  at                 TEXT NOT NULL
);
CREATE INDEX edge_breaks_transition ON edge_breaks (transition_id, at);

-- Raw: every shortlist control handed out, and what the brain picked (spec §21.2: R2 compares the pick types).
CREATE TABLE shortlists (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  job_id       TEXT NOT NULL,
  screen_id    TEXT,
  created_at   TEXT NOT NULL,
  targets_json TEXT NOT NULL,
  brake_area   TEXT,
  brake_share  REAL,
  random_share REAL NOT NULL
);
CREATE INDEX shortlists_job ON shortlists (job_id, created_at);

CREATE TABLE picks (
  id                   TEXT PRIMARY KEY,
  project_id           TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id               TEXT,
  job_id               TEXT NOT NULL,
  shortlist_id         TEXT,
  kind                 TEXT NOT NULL CHECK (kind IN ('shortlist', 'random', 'override', 'free')),
  target_id            TEXT,
  screen_id            TEXT,
  area                 TEXT,
  element_key          TEXT,
  description          TEXT,
  why                  TEXT NOT NULL,
  claim_id             TEXT,
  created_at           TEXT NOT NULL
);
CREATE INDEX picks_job ON picks (job_id, created_at);
CREATE INDEX picks_run ON picks (run_id, created_at);

-- Claims become leases on a target (screen + element) as well as on an area (spec §21.7).
ALTER TABLE claims ADD COLUMN screen_id TEXT;
ALTER TABLE claims ADD COLUMN element_key TEXT;
CREATE INDEX claims_target ON claims (project_id, screen_id, element_key) WHERE released_at IS NULL;
