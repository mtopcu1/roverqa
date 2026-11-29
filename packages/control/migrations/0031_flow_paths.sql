-- Flows are regrouped per screen sequence when an edge changes, not over the whole project: these find the edges and
-- flows of one sequence without reading the others.
CREATE INDEX IF NOT EXISTS step_edges_screens ON step_edges (project_id, json_extract(path_json, '$.screens'));
CREATE INDEX IF NOT EXISTS flows_screens ON flows (project_id, screen_ids_json);
