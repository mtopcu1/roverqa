-- Steering assigns targets (spec §21.2): control assigns each agent one target per step; the agent executes it or
-- skips it with a reason. `picks` holds the assignments: kind assigned / random (the randomness share's draw) / free
-- (nothing to assign) with the target as answered, what became of each (`outcome` executed or skipped, with the skip's reason) and the diversity
-- brake that filtered it. The shortlists the brain chose from are gone (`shortlists` dropped).
--
-- History: a shortlist pick becomes an executed assignment, a random pick an executed random one, an override (the
-- brain's own target) and free exploration become free. SQLite can't change a CHECK in place: rebuild (see 0043).

CREATE TABLE picks_new (
  id             TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id         TEXT,
  job_id         TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('assigned', 'random', 'free')),
  target_id      TEXT,
  screen_id      TEXT,
  area           TEXT,
  element_key    TEXT,
  description    TEXT,
  why            TEXT NOT NULL,
  claim_id       TEXT,
  created_at     TEXT NOT NULL,
  brake_area     TEXT,
  -- The assigned target as answered (a ShortlistTarget), null for free.
  target_json    TEXT,
  outcome        TEXT CHECK (outcome IN ('executed', 'skipped')),
  outcome_reason TEXT,
  outcome_at     TEXT
);
INSERT INTO picks_new (id, project_id, run_id, job_id, kind, target_id, screen_id, area, element_key, description, why, claim_id,
    created_at, outcome, outcome_at)
  SELECT id, project_id, run_id, job_id,
    CASE kind WHEN 'shortlist' THEN 'assigned' WHEN 'random' THEN 'random' ELSE 'free' END,
    target_id, screen_id, area, element_key, description, why, claim_id, created_at,
    CASE WHEN kind IN ('shortlist', 'random') THEN 'executed' END,
    CASE WHEN kind IN ('shortlist', 'random') THEN created_at END
  FROM picks;
DROP TABLE picks;
ALTER TABLE picks_new RENAME TO picks;
CREATE INDEX picks_job ON picks (job_id, created_at);
CREATE INDEX picks_run ON picks (run_id, created_at);

DROP TABLE shortlists;

-- Stored run metrics carry the pick counts in the new shape (same mapping as above).
UPDATE run_metrics SET metrics_json = json_set(metrics_json, '$.picks', json_object(
    'assigned', COALESCE(json_extract(metrics_json, '$.picks.shortlist'), 0),
    'random', COALESCE(json_extract(metrics_json, '$.picks.random'), 0),
    'free', COALESCE(json_extract(metrics_json, '$.picks.override'), 0) + COALESCE(json_extract(metrics_json, '$.picks.free'), 0),
    'executed', COALESCE(json_extract(metrics_json, '$.picks.shortlist'), 0) + COALESCE(json_extract(metrics_json, '$.picks.random'), 0),
    'skipped', 0,
    'follow_rate', CASE WHEN COALESCE(json_extract(metrics_json, '$.picks.shortlist'), 0) + COALESCE(json_extract(metrics_json, '$.picks.random'), 0) > 0
      THEN 1.0 ELSE 0.0 END))
  WHERE json_extract(metrics_json, '$.picks.override_ratio') IS NOT NULL;
