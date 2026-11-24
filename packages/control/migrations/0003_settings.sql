-- W2 settings backend: secret metadata (kind, label, masked hint, created/expiry) and usage-cap events.
-- Secret values stay in secrets.ciphertext (AES-256-GCM, key outside the database).

ALTER TABLE secrets ADD COLUMN secret_kind TEXT NOT NULL DEFAULT 'other';
ALTER TABLE secrets ADD COLUMN label       TEXT;
ALTER TABLE secrets ADD COLUMN hint        TEXT NOT NULL DEFAULT 'local';
ALTER TABLE secrets ADD COLUMN created_at  TEXT;
ALTER TABLE secrets ADD COLUMN expires_at  TEXT;

-- Caps reached (usage caps, spec §11): what tripped, what control did, when it cleared.
CREATE TABLE usage_cap_events (
  id          TEXT PRIMARY KEY,
  cap         TEXT NOT NULL,
  scope       TEXT NOT NULL CHECK (scope IN ('run', 'day', 'account')),
  run_id      TEXT REFERENCES runs(id) ON DELETE CASCADE,
  value       REAL NOT NULL,
  limit_value REAL NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('stop_run', 'pause_fleet', 'no_new_jobs')),
  reason      TEXT NOT NULL,
  at          TEXT NOT NULL,
  cleared_at  TEXT
);
CREATE INDEX usage_cap_events_at ON usage_cap_events (at);
CREATE INDEX usage_cap_events_active ON usage_cap_events (cleared_at) WHERE cleared_at IS NULL;
