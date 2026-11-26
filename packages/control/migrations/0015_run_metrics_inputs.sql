-- Run metrics: the mark of the inputs a stored snapshot was computed from, so a final snapshot is refreshed when
-- verification work for the run's findings (usage, status changes, verification jobs) lands after the run ended.
ALTER TABLE run_metrics ADD COLUMN inputs_mark TEXT;
