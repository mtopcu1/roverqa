-- order-independent: adds hosts and host_slots and agents.host_id; its 0003 siblings touch findings, secrets and usage caps only.
-- Agent hosts & enrollment (M1 W2). A host is a machine that runs agents; docker hosts run one `roverqa-host`
-- supervisor that dials out and starts one fresh agent container per job (host_slots).

CREATE TABLE hosts (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  platform         TEXT NOT NULL CHECK (platform IN ('docker', 'windows-native', 'linux-native')),
  max_agents       INTEGER NOT NULL CHECK (max_agents >= 0),
  draining         INTEGER NOT NULL DEFAULT 0,
  agent_image      TEXT,
  -- Single-use join token: only its hash, cleared when it is exchanged.
  join_token_hash  TEXT UNIQUE,
  join_expires_at  TEXT,
  -- Per-host credential (`rqh_...`): only its hash. Kept after revoke so the host is told it was revoked.
  credential_hash  TEXT UNIQUE,
  version          TEXT,
  hostname         TEXT,
  last_seen_at     TEXT,
  resources_json   TEXT,
  docker_json      TEXT,
  doctor_json      TEXT,
  update_json      TEXT,
  created_at       TEXT NOT NULL,
  enrolled_at      TEXT,
  revoked_at       TEXT
);

-- One row per job placed on a host: the per-job agent (pre-registered) and its token, and the container once known.
-- `stopping` = the job ended; the agent may still be flushing. The row (and the agent token) goes away once the
-- container is gone. The agent row stays (jobs and sessions reference it).
CREATE TABLE host_slots (
  job_id        TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  host_id       TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  agent_id      TEXT NOT NULL REFERENCES agents(id),
  token_id      TEXT NOT NULL REFERENCES api_tokens(id),
  container_id  TEXT,
  state         TEXT NOT NULL CHECK (state IN ('starting', 'running', 'stopping')),
  created_at    TEXT NOT NULL,
  ended_at      TEXT
);
CREATE INDEX host_slots_host ON host_slots (host_id);

-- Agents started by a supervisor carry their host; NULL = started by hand (the `manual` pseudo-host).
ALTER TABLE agents ADD COLUMN host_id TEXT;
