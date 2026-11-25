-- Verification pipeline (docs/reference/findings.md#symptom-check, #dedupe-and-known-limits): the symptom kind the
-- agent reported (static / change), the sightings clustered onto a finding before any verification job, and which
-- sighting's recorded session the paths are built from (rotated after an inconclusive round).
ALTER TABLE findings ADD COLUMN symptom_kind TEXT CHECK (symptom_kind IS NULL OR symptom_kind IN ('static', 'change'));
ALTER TABLE findings ADD COLUMN sightings_json TEXT;
ALTER TABLE findings ADD COLUMN path_source TEXT;
