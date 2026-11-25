-- Grace period (docs/findings.md#slow-response-and-no-reaction): what kind of problem a finding is (bug,
-- slow_response, no_reaction), the response time measured at discovery, and the time measured on each replay.
ALTER TABLE findings ADD COLUMN kind TEXT NOT NULL DEFAULT 'bug';
ALTER TABLE findings ADD COLUMN timing_json TEXT;
ALTER TABLE repro_attempts ADD COLUMN response_json TEXT;
