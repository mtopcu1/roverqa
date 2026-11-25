-- Identity v3: screenshot layout signatures (map/visual.ts), one per observation, computed by control from the stored
-- screenshot. A cache: derived from the raw image, recomputed when VISUAL_VERSION changes. signature NULL = the
-- image exists but could not be decoded (not retried until the version changes).
CREATE TABLE observation_visuals (
  observation_id TEXT PRIMARY KEY REFERENCES observations(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  signature BLOB
);
