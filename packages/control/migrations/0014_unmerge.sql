-- Unmerge (docs/reference/findings.md#dedupe-and-known-limits): the clusters a user took a finding out of, so
-- dedupe never clusters the pair again. JSON array of finding ids; NULL = never unmerged.
ALTER TABLE findings ADD COLUMN unmerged_from_json TEXT;
