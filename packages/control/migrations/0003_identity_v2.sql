-- Identity keys v2 (spec §22): control re-derives the identity key and canonical text from the stored description.
-- Rows with key_version below the code's IDENTITY_VERSION are re-derived (and re-embedded when the text changed)
-- by MapEngine.upgradeIdentity on start, followed by a map rebuild. The derived layer is recomputable, so this is
-- safe to run on existing data.
ALTER TABLE observations ADD COLUMN key_version INTEGER NOT NULL DEFAULT 0;
