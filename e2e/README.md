# End-to-end test

The whole Rover QA stack in Docker Compose, checked by Playwright: control + dashboard, the TaskBoard sample app and one agent. It needs no network and no model: the brain is a script and the vision endpoint is a mock. CI runs it as the `e2e` job.

```mermaid
flowchart LR
  Test[Playwright<br/>tests/stack.spec.ts] -- "REST + SSE" --> Control
  Test -- "dashboard pages" --> Control
  Agent -- "steps, blobs, identify RPC" --> Control
  Agent -- "claude CLI stand-in" --> Brain["fake-brain/claude.mjs<br/>(scripted MCP caller)"]
  Agent -- "describe, plan, locate" --> Vision["mock-vision/server.mjs"]
  Agent -- "clicks" --> App[TaskBoard]
  Scenario[(scenario.json)] --> Brain
  Scenario --> Vision
```

## Run it

```bash
bash e2e/run.sh
```

You should see `10 passed` after about a minute once the images are built. `KEEP=1 bash e2e/run.sh` leaves the stack running (dashboard on `http://localhost:18640` for slot 0, password in `e2e/e2e.env`).

> [!NOTE]
> The first run needs Chromium for Playwright: `pnpm --filter @roverqa/e2e exec playwright install chromium`.

## Several runs on one Docker host

`E2E_SLOT=<SLOT>` (0-9, default 0) gives a run its own compose project, image names and host ports, so several e2e runs can share one Docker daemon. CI sets it from the self-hosted runner's name: `rq-pc-<N>` runs slot N, every other runner (GitHub-hosted too) slot 0. [`slot.sh`](slot.sh) computes the values; `pnpm --filter @roverqa/e2e test` checks them.

```bash
E2E_SLOT=<SLOT> bash e2e/run.sh
```

- `<SLOT>`: a single digit, 0-9. Run each slot from its own checkout, as CI runners do: Playwright clears `e2e/test-results/` at start.

| Slot | Compose project and image prefix | Control | TaskBoard | TaskBoard 2 | Mock vision |
|---|---|---|---|---|---|
| 0 (default) | `roverqa-e2e` | 18640 | 18080 | 18081 | 18000 |
| 1 | `roverqa-e2e-1` | 18740 | 18180 | 18181 | 18100 |
| 2 | `roverqa-e2e-2` | 18840 | 18280 | 18281 | 18200 |
| N | `roverqa-e2e-N` | 18640 + N × 100 | 18080 + N × 100 | 18081 + N × 100 | 18000 + N × 100 |

Ports listen on 127.0.0.1 only. The four bases end in different two-digit numbers, so no two slots ever share a port, and no slot uses the `deploy/` defaults (8640, 8080, 8081) or the scale test's 18650.

```mermaid
flowchart LR
  R1[runner rq-pc-1] -- "E2E_SLOT=1" --> P1["project roverqa-e2e-1<br/>ports 18740, 18180, ..."]
  R2[runner rq-pc-2] -- "E2E_SLOT=2" --> P2["project roverqa-e2e-2<br/>ports 18840, 18280, ..."]
  P1 --> D[(one Docker daemon<br/>shared layer cache)]
  P2 --> D
```

> [!NOTE]
> Every `docker compose` call in `run.sh` uses `-p <project>`, so its cleanup only touches its own slot. A run killed before its cleanup leaves its stack behind; the next run on the same slot removes it first.

## In CI

The `e2e` job runs in the merge queue and on pull requests with the `e2e` label. On GitHub-hosted runners it takes about 3 minutes: images from the layer cache, then the stack, then the tests. Why: [D12](../docs/reference/decisions/D12.md).

```mermaid
flowchart LR
  Main[push to main] --> Cache["e2e-cache.yml<br/>builds, writes the cache"]
  Cache --> GHA[(GitHub Actions cache<br/>e2e-control, e2e-taskboard, e2e-agent)]
  GHA -- "read only" --> Job["ci.yml e2e job<br/>merge queue, e2e label"]
  Nightly["e2e-nightly.yml<br/>02:23 UTC"] -- "--pull --no-cache" --> Fresh[fresh build + suite]
```

| Workflow | When | Layer cache | Typical time |
|---|---|---|---|
| `ci.yml`, job `e2e` | merge queue, `e2e` label | reads | about 3 min |
| `e2e-cache.yml` | push to main, by hand | writes | under 1 min warm, about 4 min cold |
| `e2e-nightly.yml` | daily, by hand | none (`E2E_FRESH=1`) | about 7 min |

Run the nightly by hand, for example after a base image bump (bash, any machine with an authenticated `gh`):

```bash
gh workflow run e2e-nightly.yml
```

Check it works: `gh run list --workflow e2e-nightly.yml --limit 1` shows the run.

`run.sh` settings CI uses:

| Variable | Effect |
|---|---|
| `E2E_COMPOSE_EXTRA` | Extra compose files, space-separated (the cache files) |
| `E2E_BUILD_ONLY=1` | Build the images, then stop |
| `E2E_FRESH=1` | Build with `--pull --no-cache` |
| `E2E_WAIT_BG=<NAME>` | Wait for a background step started with `scripts/ci/bg.sh start <NAME>` before Playwright |

## What it checks

| Test | Proves |
|---|---|
| agent connects | token from bootstrap, WebSocket handshake |
| run → job → script | job assignment, MCP tools, Midscene acting on the real app, `step.created` over SSE |
| steps and screenshots | step records via the API, sequence numbers, blob upload and download, credentials never recorded |
| map | screen identification RPC, ≥ 5 screens, transitions |
| suspect | `report_suspect` → finding |
| grace period | The sample app's **History** dialog (opens after 2 s) becomes a **Slow response** finding; its **Watch** button (never reacts) a **No reaction** finding |
| dashboard | real-API mode: Overview, Map, Live feed, Findings with that data, no console errors |
| stop | graceful stop of the run and the job |

## Scale test (real Docker)

[scale/README.md](scale/README.md): App inside the agent with two host supervisors, one fresh container per job. Not in CI (about 9 minutes); run it with `bash e2e/scale/run.sh`.

## How the fakes work

| Part | File | Behaviour |
|---|---|---|
| Script | `scenario.json` | `steps` (tool calls), `acts` (scripted Midscene actions with target boxes), `screens` (canned descriptions) |
| Fake brain | `fake-brain/claude.mjs` | Speaks `claude -p` stream-json, calls the MCP tools in order, 4 per part, survives `--resume` |
| Mock vision | `mock-vision/server.mjs` | Describe → current screen; planning → next scripted action, then `complete`; grey zone → title match |

## Troubleshooting

| Error | Fix |
|---|---|
| A tap lands on the wrong element after a sample-app UI change | Regenerate the boxes: start TaskBoard, then `TASKBOARD_URL=http://localhost:8080 node e2e/scripts/measure-targets.mjs --write`. |
| `step.created events over SSE` times out | Read `e2e/test-results/compose.log` (agent and mock-vision lines). |
| `port is already allocated` | Another run uses the same slot, or another program the port: run on another slot (`E2E_SLOT=<SLOT>`), or stop it (`docker compose -p roverqa-e2e-<SLOT> down -v`). |
| `E2E_SLOT must be a single digit 0-9` | Use 0-9. |
| `ROVERQA_IMAGE_PREFIX` required (`run e2e/run.sh`) | The e2e compose files need `run.sh`, which sets the slot's image prefix. |
| `e2e` job builds every layer again (`images built` well over a minute) | The cache is written on main only: a change to a Dockerfile or the lockfile misses it until it merges. Otherwise check that the last `e2e cache` run on main passed. |
| Nightly fails but the merge queue passes | An upstream base image or package broke a fresh build. Read the nightly's build log; pin or fix it before the cache expires. |
| `Low disk` warning | Free space stayed under 30 GB after the cleanup. Raise `E2E_DISK_NEED_GB` or delete more in `scripts/ci/free-disk.sh`. |
| A stack left over after a crash | `docker compose -p roverqa-e2e-<SLOT> down -v --remove-orphans` (the slot's next run does this too). |
