-- Engine leads that go to verification are capped per run and screen (Project.engine_lead_suspects_per_screen,
-- engine/leads.ts). `run_id`: the run of the job the lead's fact came from (the job's own id for a job outside a
-- run); `screen_id`: the screen the lead is about. A lead past the cap is kept with status `capped`.
ALTER TABLE engine_leads ADD COLUMN run_id TEXT;
ALTER TABLE engine_leads ADD COLUMN screen_id TEXT;
CREATE INDEX engine_leads_run_screen ON engine_leads (project_id, run_id, screen_id, status);
