# Control benchmark (in-process)

Times the hot paths that limit how many agents one control can serve. It runs control in one Node process against a SQLite file, with no Docker, network, models or agents. Use it to compare a change with `main`.

```mermaid
flowchart LR
  Seed["TaskBoard fixture"] --> Grow["grow: clone jobs into the same runs, then clone whole runs"]
  Grow --> DB[("control.db (temp dir)")]
  DB --> Sections["sections: getRun, ..."]
  Sections --> Table["Markdown table or JSON"]
```

## Run it

1. Run the benchmark (bash, repo root):

   ```bash
   pnpm --filter @roverqa/control bench -- --run-copies <RUN_COPIES> --history-copies <HISTORY_COPIES>
   ```

   - `<RUN_COPIES>`: how many times every run's jobs are cloned into the same run (default `50`: the measured run gets about 100 jobs).
   - `<HISTORY_COPIES>`: how many times every run is then cloned as a new run (default `4`: about 40k steps of project history).

2. Compare with `main` (bash, repo root): run the same command on a checkout of `main` with the same options. The script only uses control's public classes, so it runs on older code too; a section whose code is missing fails with a clear error.

Check it works: the first line prints the grown size, for example `size: {"steps":40290,...}`, followed by one table row per measure.

## Options

| Option | Default | Meaning |
|---|---|---|
| `--run-copies N` | `50` | Jobs per run multiplier (run size) |
| `--history-copies N` | `4` | Runs multiplier (project history) |
| `--iterations N` | `10` | Timed calls per measure |
| `--only a,b` | all | Run only these sections |
| `--json` | off | Print JSON instead of a table |

## Sections

| Section | Measures |
|---|---|
| `getRun` | `GET /runs/{id}` of the run with the most jobs: with the clock moved past every cache (`uncached`) and back to back |
| `history` | Run metrics computed from raw rows, and the run report written when a run ends |
| `sseStalled` | Heap growth and subscribers left after 3 live-event clients stop reading while 30k events are published (run with `NODE_OPTIONS=--expose-gc` for stable numbers) |
| `steering` | The targets the checker of one job says are left (first call, then repeated) and the session brief, over the whole grown history |
| `ingest` | 8 observations with full-HD screenshots: time per ingest and the longest event-loop stall meanwhile |
| `tick` | With 1,000 queued jobs and no free slot: one dispatch pass, one usage-cap pass, and 1,000 usage reports in a row (total time and dispatch passes they caused) |
| `statements` | Microseconds per call of a primary-key lookup and a small join through `one`/`all`, preparing included |

## Troubleshooting

| Error | Fix |
|---|---|
| `Cannot find module` | Run it through `pnpm --filter @roverqa/control bench`, which sets the `@roverqa/source` condition. |
| Grow takes minutes | Lower `--history-copies` or `--run-copies`: each copy adds the whole data set again. |
