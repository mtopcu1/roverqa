-- order-independent: adds runs.file_issues; 0015_run_metrics_inputs touches run_metrics only.
-- Launch sheet "File confirmed bugs to GitHub" (docs/reference/runs.md): per run, 1 = file, 0 = don't,
-- NULL = the project's default (github.auto_file).
ALTER TABLE runs ADD COLUMN file_issues INTEGER;
