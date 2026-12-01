-- Leads pulled from the engine (engine/leads.ts).
-- engine_fact_refs: where each forwarded fact came from (job, session, step), so a lead about a fact becomes a suspect
-- on that session and step. Kept as long as a fact may wait for the engine.
CREATE TABLE engine_fact_refs (
  fact_id     TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  job_id      TEXT NOT NULL,
  session_id  TEXT,
  step_id     TEXT,
  received_at TEXT NOT NULL
);
CREATE INDEX engine_fact_refs_received ON engine_fact_refs (received_at);

-- Per project, the cursor of the last page of leads read; null = from the start.
CREATE TABLE engine_lead_cursors (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  cursor     TEXT,
  polled_at  TEXT NOT NULL
);

-- Every lead control read, by the engine's id. `status`: `suspect` (stored as a finding, `finding_id`), `warning`
-- (kept for a user to promote, never verified), `dismissed`, or `unmapped` (no finding could be made: `note` says why;
-- tried again when the lead is read again).
CREATE TABLE engine_leads (
  lead_id    TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status     TEXT NOT NULL,
  finding_id TEXT REFERENCES findings(id) ON DELETE SET NULL,
  lead_json  TEXT NOT NULL,
  raised_at  TEXT NOT NULL,
  pulled_at  TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  note       TEXT
);
CREATE INDEX engine_leads_project ON engine_leads (project_id, status, raised_at);
