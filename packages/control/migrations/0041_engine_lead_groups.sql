-- The lead group of an engine lead (engine/leads.ts leadGroupKey): its screen, its rule and what it measured. A new
-- lead whose group already has an open finding becomes a sighting of that finding instead of a finding of its own.
ALTER TABLE engine_leads ADD COLUMN group_key TEXT;
CREATE INDEX engine_leads_group ON engine_leads (project_id, group_key);
