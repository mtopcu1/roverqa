-- A user's dismissal of a warning, told to the engine (engine/leads.ts). `dismiss_state`: `pending` (not sent yet),
-- `failed` (the last try failed: `dismiss_error`) or `sent`; NULL = no dismissal to tell. Pending and failed ones are
-- tried again on the leads poll, backing off, until the engine has them.
ALTER TABLE engine_leads ADD COLUMN dismiss_state TEXT;
ALTER TABLE engine_leads ADD COLUMN dismiss_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE engine_leads ADD COLUMN dismiss_error TEXT;
ALTER TABLE engine_leads ADD COLUMN dismiss_tried_at TEXT;
CREATE INDEX engine_leads_dismissals ON engine_leads (dismiss_state) WHERE dismiss_state IN ('pending', 'failed');
