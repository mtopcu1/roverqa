-- Usage caps count today's vision calls from this index alone (source, then time, with the call count), not from a
-- scan of all usage history.
CREATE INDEX IF NOT EXISTS usage_source_time ON usage_records (source, at, image_count);
