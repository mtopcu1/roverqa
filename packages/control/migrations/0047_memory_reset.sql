-- Memory starts from zero (memory/reset.ts). The projects that exist at this point are marked once; control then, per
-- project and in one transaction: empties its mirrors of what the engine holds, closes the open leads with the reason
-- "rebuilt", and leaves its own map and steering picks as they are, as the archive that only runs with the built-in
-- checker read. Findings, their history and their evidence are not touched. A project made later has no row here: its
-- memory is new already.
--
-- `state`: `pending` (marked here, not done yet) or `done` (`at` says when, `counts_json` what was emptied, closed and
-- kept, by table).
CREATE TABLE memory_resets (
  project_id  TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  state       TEXT NOT NULL CHECK (state IN ('pending', 'done')),
  at          TEXT,
  counts_json TEXT,
  CHECK ((state = 'done') = (at IS NOT NULL)),
  CHECK ((state = 'done') = (counts_json IS NOT NULL))
);

INSERT INTO memory_resets (project_id, state) SELECT id, 'pending' FROM projects;
