-- The verification verdict the repro layers reached and the findings flow has not applied yet (a Verdict as JSON).
-- Stored, so a restart or a throw between the verdict and the status move does not lose it: the sweep applies it.
ALTER TABLE findings ADD COLUMN pending_verdict_json TEXT;
