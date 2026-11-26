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

You should see `9 passed` after about a minute once the images are built. `KEEP=1 bash e2e/run.sh` leaves the stack running (dashboard on `http://localhost:18640`, password in `e2e/e2e.env`).

> [!NOTE]
> The first run needs Chromium for Playwright: `pnpm --filter @roverqa/e2e exec playwright install chromium`.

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
| `port is already allocated` | Change `ROVERQA_PORT` / `TASKBOARD_PORT` in `e2e/e2e.env`. |
