-- Rover QA control database, schema v1. Mirrors the zod data model in @roverqa/shared.
-- Requires the sqlite-vec extension to be loaded before this runs (vec0 virtual tables at the end).
--
-- Conventions:
--   * Ids are TEXT `<prefix>_<suffix>` from the shared schemas. Raw records use agent-generated ids so re-delivery
--     after a reconnect is an idempotent upsert.
--   * Timestamps are TEXT ISO-8601 UTC. Booleans are INTEGER 0/1.
--   * Nested objects that are only ever read whole are stored as JSON TEXT (`*_json`), validated by zod on the way
--     in and out. Columns that are filtered, joined or sorted on are real columns.
--   * RAW tables (append-only; the source of truth): runs/jobs/sessions/steps, observations, corrections, findings
--     and their events, usage, limits. DERIVED tables (rewritten on recompute): screens, screen_members,
--     transitions, flows, uncertain_pairs. A full recompute deletes derived rows and replays raw rows.
--   * Tables that have an embedding use an INTEGER rowid that is also the rowid in their vec0 table.

PRAGMA foreign_keys = ON;

-- ------------------------------------------------------------------ admin, projects, settings, secrets

CREATE TABLE projects (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  config_json TEXT NOT NULL,              -- ProjectConfig (personas, target, pinning, github, known_limits)
  created_at  TEXT NOT NULL
);

CREATE TABLE settings (
  key        TEXT PRIMARY KEY,            -- 'brain' | 'vision_endpoints' | 'vision_cost' | 'timeouts' | ...
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE admin (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  password_hash TEXT NOT NULL,            -- set at first start
  created_at    TEXT NOT NULL
);

CREATE TABLE api_tokens (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  scope        TEXT NOT NULL CHECK (scope IN ('api', 'agent')),
  token_hash   TEXT NOT NULL UNIQUE,      -- only the hash is stored; the secret is shown once
  created_at   TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at   TEXT
);

-- Encrypted secret store: test credentials ({{cred:name}}) and `secret:name` refs from config.
CREATE TABLE secrets (
  project_id          TEXT REFERENCES projects(id) ON DELETE CASCADE,  -- NULL = global (`secret:` refs)
  name                TEXT NOT NULL,
  kind                TEXT NOT NULL CHECK (kind IN ('credential', 'secret')),
  ciphertext          BLOB,
  nonce               BLOB,
  description         TEXT NOT NULL DEFAULT '',
  mask_in_screenshots INTEGER NOT NULL DEFAULT 1,
  updated_at          TEXT
);
CREATE UNIQUE INDEX secrets_name ON secrets (COALESCE(project_id, ''), kind, name);

-- ------------------------------------------------------------------ agents and protocol state

CREATE TABLE agents (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  platform          TEXT NOT NULL,
  version           TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('online', 'busy', 'paused', 'offline')),
  current_job_id    TEXT,
  token_id          TEXT REFERENCES api_tokens(id),
  last_heartbeat_at TEXT,
  resume_token      TEXT,
  last_agent_seq    INTEGER NOT NULL DEFAULT 0,   -- highest durable agent→control seq stored
  last_control_seq  INTEGER NOT NULL DEFAULT 0,   -- highest durable control→agent seq assigned
  acked_control_seq INTEGER NOT NULL DEFAULT 0,   -- highest control→agent seq the agent acked
  created_at        TEXT NOT NULL
);

-- Durable control→agent messages, kept until acked and resent on resume.
CREATE TABLE agent_outbox (
  agent_id     TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  seq          INTEGER NOT NULL,
  type         TEXT NOT NULL,
  message_json TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  acked_at     TEXT,
  PRIMARY KEY (agent_id, seq)
);

-- ------------------------------------------------------------------ runs (raw)

CREATE TABLE runs (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status      TEXT NOT NULL CHECK (status IN ('queued', 'running', 'paused', 'stopping', 'completed', 'failed', 'cancelled')),
  fleet_json  TEXT NOT NULL,
  build_id    TEXT,
  changelog   TEXT,
  created_at  TEXT NOT NULL,
  started_at  TEXT,
  ended_at    TEXT,
  end_reason  TEXT CHECK (end_reason IN ('done', 'timeout', 'manual_stop', 'usage_cap', 'error')),
  report_json TEXT
);
CREATE INDEX runs_project ON runs (project_id, created_at DESC);

CREATE TABLE jobs (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id          TEXT REFERENCES runs(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('mission', 'discovery', 'repro')),
  persona_id      TEXT NOT NULL,
  mode_json       TEXT,
  finding_id      TEXT,
  agent_id        TEXT REFERENCES agents(id),
  status          TEXT NOT NULL CHECK (status IN ('queued', 'assigned', 'starting', 'running', 'paused', 'stopping', 'completed', 'failed', 'cancelled')),
  created_at      TEXT NOT NULL,
  started_at      TEXT,
  ended_at        TEXT,
  outcome_summary TEXT
);
CREATE INDEX jobs_run ON jobs (run_id);
CREATE INDEX jobs_queue ON jobs (status, created_at);

CREATE TABLE sessions (
  id                  TEXT PRIMARY KEY,
  job_id              TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  agent_id            TEXT NOT NULL REFERENCES agents(id),
  idx                 INTEGER NOT NULL,
  claude_session_id   TEXT,
  environment_json    TEXT NOT NULL,      -- SessionEnvironment: start state + environment (spec §7.2)
  started_at          TEXT NOT NULL,
  ended_at            TEXT,
  end_reason          TEXT,
  continuations       INTEGER NOT NULL DEFAULT 0,
  peak_context_tokens INTEGER NOT NULL DEFAULT 0,
  UNIQUE (job_id, idx)
);

-- Content-addressed blob store index. Files live under <data_dir>/blobs/<aa>/<sha256>.
CREATE TABLE blobs (
  sha256     TEXT PRIMARY KEY,
  mime       TEXT NOT NULL,
  bytes      INTEGER NOT NULL,
  width      INTEGER,
  height     INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE steps (
  id                     TEXT PRIMARY KEY,
  project_id             TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id                 TEXT REFERENCES runs(id) ON DELETE CASCADE,
  job_id                 TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  session_id             TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq                    INTEGER NOT NULL,
  tool                   TEXT NOT NULL,
  instruction            TEXT,              -- credential references only, never values
  brain_thought          TEXT,
  started_at             TEXT NOT NULL,
  ended_at               TEXT NOT NULL,
  timings_json           TEXT NOT NULL,
  substeps_json          TEXT NOT NULL,     -- SubStep[]: Midscene plan/locate/action with coords, typed text, shots
  screenshot_before_json TEXT,
  screenshot_after_json  TEXT NOT NULL,
  observation_ids_json   TEXT NOT NULL,
  screen_at_capture_json TEXT NOT NULL,
  result_status          TEXT NOT NULL CHECK (result_status IN ('ok', 'failed', 'partial')),
  result_json            TEXT NOT NULL,
  vision_tokens_json     TEXT NOT NULL,
  UNIQUE (session_id, seq)
);
CREATE INDEX steps_job ON steps (job_id, started_at);

-- ------------------------------------------------------------------ map: raw observations

CREATE TABLE observations (
  rowid              INTEGER PRIMARY KEY,   -- = vec_observations.rowid
  id                 TEXT NOT NULL UNIQUE,
  project_id         TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id         TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  step_id            TEXT NOT NULL,         -- no FK: observations arrive before their step
  source             TEXT NOT NULL CHECK (source IN ('after_act', 'look', 'plan_screenshot', 'route_check', 'repro')),
  substep_index      INTEGER,
  captured_at        TEXT NOT NULL,
  image_json         TEXT NOT NULL,
  phash              TEXT NOT NULL,
  description_from   TEXT,
  description_json   TEXT NOT NULL,         -- ScreenDescription (structured fields)
  key_area           TEXT NOT NULL,         -- IdentityKey, normalised: exact-match pre-filter
  key_kind           TEXT NOT NULL,
  key_overlay        TEXT,
  canonical_text     TEXT NOT NULL,         -- what was embedded
  embedding_model    TEXT,                  -- NULL until control has embedded it
  scroll_json        TEXT NOT NULL,
  build_id           TEXT
);
CREATE INDEX observations_key ON observations (project_id, key_area, key_kind, key_overlay);
CREATE INDEX observations_step ON observations (step_id);
CREATE INDEX observations_time ON observations (project_id, captured_at);

-- Raw: user corrections, anchored on observation ids so they replay on every recompute.
CREATE TABLE corrections (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('merge', 'split', 'rename')),
  change_json TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  undone_at   TEXT
);
CREATE INDEX corrections_project ON corrections (project_id, created_at);

-- ------------------------------------------------------------------ map: derived (recomputable)

CREATE TABLE derivations (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  reason          TEXT NOT NULL CHECK (reason IN ('incremental', 'correction', 'matcher_change', 'manual')),
  matcher_version TEXT NOT NULL,
  embedder_model  TEXT NOT NULL,
  match_threshold REAL NOT NULL,
  started_at      TEXT NOT NULL,
  finished_at     TEXT,
  map_version     INTEGER NOT NULL,
  UNIQUE (project_id, map_version)
);

CREATE TABLE screens (
  id                       TEXT PRIMARY KEY,
  project_id               TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name                     TEXT NOT NULL,
  name_source              TEXT NOT NULL CHECK (name_source IN ('auto', 'user', 'seed')),
  key_area                 TEXT NOT NULL,
  key_kind                 TEXT NOT NULL,
  key_overlay              TEXT,
  canonical_observation_id TEXT REFERENCES observations(id),
  canonical_text           TEXT NOT NULL,
  thumbnail_json           TEXT,
  visit_count              INTEGER NOT NULL DEFAULT 0,
  observation_count        INTEGER NOT NULL DEFAULT 0,
  first_seen_at            TEXT,
  last_seen_at             TEXT,
  regions_seen_json        TEXT NOT NULL DEFAULT '[]',
  has_unseen_scroll        INTEGER NOT NULL DEFAULT 0,
  seed_only                INTEGER NOT NULL DEFAULT 0,
  changed_in_build         TEXT,
  derivation_id            TEXT NOT NULL REFERENCES derivations(id)
);
CREATE INDEX screens_key ON screens (project_id, key_area, key_kind, key_overlay);

CREATE TABLE screen_members (
  observation_id TEXT PRIMARY KEY REFERENCES observations(id) ON DELETE CASCADE,
  screen_id      TEXT NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
  method         TEXT NOT NULL CHECK (method IN ('exact_key', 'route_prediction', 'embedding', 'grey_zone', 'new', 'correction')),
  similarity     REAL,
  derivation_id  TEXT NOT NULL REFERENCES derivations(id)
);
CREATE INDEX screen_members_screen ON screen_members (screen_id);

CREATE TABLE transitions (
  id               TEXT PRIMARY KEY,
  project_id       TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  from_screen_id   TEXT NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
  to_screen_id     TEXT NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
  action           TEXT NOT NULL,
  action_kind      TEXT NOT NULL,
  replay_json      TEXT NOT NULL,
  traversals       INTEGER NOT NULL,
  outcome_count    INTEGER NOT NULL,
  nondeterministic INTEGER NOT NULL DEFAULT 0,
  first_step_id    TEXT NOT NULL,
  last_step_id     TEXT NOT NULL,
  last_seen_at     TEXT NOT NULL,
  derivation_id    TEXT NOT NULL REFERENCES derivations(id),
  UNIQUE (from_screen_id, action, to_screen_id)
);
CREATE INDEX transitions_from ON transitions (from_screen_id);

CREATE TABLE flows (
  rowid             INTEGER PRIMARY KEY,   -- = vec_flow_intents.rowid
  id                TEXT NOT NULL UNIQUE,
  project_id        TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  intent            TEXT NOT NULL,
  screen_ids_json   TEXT NOT NULL,
  action_kinds_json TEXT NOT NULL,
  times_covered     INTEGER NOT NULL DEFAULT 0,
  last_covered_at   TEXT,
  session_ids_json  TEXT NOT NULL DEFAULT '[]',
  derivation_id     TEXT NOT NULL REFERENCES derivations(id)
);

CREATE TABLE uncertain_pairs (
  id                       TEXT PRIMARY KEY,
  project_id               TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  observation_id           TEXT NOT NULL REFERENCES observations(id) ON DELETE CASCADE,
  candidate_screen_id      TEXT NOT NULL,
  assigned_screen_id       TEXT NOT NULL,
  similarity               REAL NOT NULL,
  grey_zone_choice         TEXT NOT NULL CHECK (grey_zone_choice IN ('candidate', 'none', 'not_run')),
  status                   TEXT NOT NULL CHECK (status IN ('open', 'resolved_same', 'resolved_different')),
  resolution_correction_id TEXT REFERENCES corrections(id),
  created_at               TEXT NOT NULL,
  derivation_id            TEXT NOT NULL REFERENCES derivations(id)
);
CREATE INDEX uncertain_pairs_open ON uncertain_pairs (project_id, status);

-- ------------------------------------------------------------------ findings (raw)

CREATE TABLE findings (
  rowid               INTEGER PRIMARY KEY,  -- = vec_findings.rowid
  id                  TEXT NOT NULL UNIQUE,
  project_id          TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status              TEXT NOT NULL CHECK (status IN ('suspect', 'repro_queued', 'repro_running', 'reproduced', 'confirmed', 'filed', 'unconfirmed', 'dropped', 'rejected', 'duplicate', 'known_limit')),
  title               TEXT NOT NULL,
  severity            TEXT NOT NULL CHECK (severity IN ('P0', 'P1', 'P2', 'P3')),
  expected            TEXT NOT NULL,
  actual              TEXT NOT NULL,
  reported_steps      TEXT NOT NULL,
  symptom_check       TEXT NOT NULL,
  screen_id           TEXT,                 -- derived screen at report time; may be stale after recompute
  reported_step_id    TEXT NOT NULL,
  reported_session_id TEXT NOT NULL REFERENCES sessions(id),
  reported_at         TEXT NOT NULL,
  dedupe_key          TEXT NOT NULL,
  duplicate_of        TEXT REFERENCES findings(id),
  evidence_json       TEXT NOT NULL,
  repro_path_json     TEXT NOT NULL DEFAULT '[]',
  issue_json          TEXT,
  updated_at          TEXT NOT NULL
);
CREATE INDEX findings_status ON findings (project_id, status, reported_at DESC);
CREATE INDEX findings_dedupe ON findings (project_id, dedupe_key);

CREATE TABLE finding_events (
  id          INTEGER PRIMARY KEY,
  finding_id  TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
  at          TEXT NOT NULL,
  from_status TEXT,
  to_status   TEXT NOT NULL,
  actor       TEXT NOT NULL CHECK (actor IN ('agent', 'control', 'user')),
  note        TEXT
);
CREATE INDEX finding_events_finding ON finding_events (finding_id, at);

CREATE TABLE repro_attempts (
  id                TEXT PRIMARY KEY,
  finding_id        TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
  job_id            TEXT NOT NULL REFERENCES jobs(id),
  started_at        TEXT NOT NULL,
  ended_at          TEXT,
  outcome           TEXT CHECK (outcome IN ('reproduced', 'not_reproduced', 'path_failed', 'error')),
  failed_at_step    INTEGER,
  vision_check_json TEXT
);
CREATE INDEX repro_attempts_finding ON repro_attempts (finding_id, started_at);

-- ------------------------------------------------------------------ claims, usage (raw)

CREATE TABLE claims (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  job_id          TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  agent_id        TEXT NOT NULL REFERENCES agents(id),
  area            TEXT NOT NULL,
  screen_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at      TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  released_at     TEXT
);
CREATE INDEX claims_active ON claims (project_id, area, expires_at) WHERE released_at IS NULL;

CREATE TABLE usage_records (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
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
  cost_usd           REAL
);
CREATE INDEX usage_time ON usage_records (project_id, at);
CREATE INDEX usage_persona ON usage_records (persona_id, at);

CREATE TABLE account_limit_samples (
  id                  TEXT PRIMARY KEY,
  at                  TEXT NOT NULL,
  source              TEXT NOT NULL CHECK (source IN ('oauth_usage', 'stream_rate_limit_event')),
  five_hour_pct       REAL,
  seven_day_pct       REAL,
  five_hour_resets_at TEXT,
  seven_day_resets_at TEXT
);
CREATE INDEX account_limits_time ON account_limit_samples (at);

-- ------------------------------------------------------------------ vectors (sqlite-vec)
-- 384 dims = Xenova/multilingual-e5-small (the M1 default embedder). Vectors are L2-normalised; cosine distance.
-- Switching to an embedder with other dims needs a new migration that creates *_v2 tables and re-embeds.

CREATE VIRTUAL TABLE vec_observations USING vec0(
  project_id TEXT PARTITION KEY,
  embedding FLOAT[384] distance_metric=cosine
);

CREATE VIRTUAL TABLE vec_flow_intents USING vec0(
  project_id TEXT PARTITION KEY,
  embedding FLOAT[384] distance_metric=cosine
);

CREATE VIRTUAL TABLE vec_findings USING vec0(
  project_id TEXT PARTITION KEY,
  embedding FLOAT[384] distance_metric=cosine
);
