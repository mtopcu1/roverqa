# @roverqa/control

Control is the server the agents and the dashboard talk to. It holds Rover's memory (SQLite + sqlite-vec), derives the screen map, hands out jobs and stores everything agents report. It implements the contract in [`@roverqa/shared`](../shared).

```mermaid
flowchart LR
  Agent -- "WebSocket /api/v1/agent/ws<br/>(hello, durable frames, RPC)" --> Hub
  Agent -- "PUT /api/v1/agent/blobs/{sha256}" --> Blobs[(blob store)]
  Dashboard -- "REST /api/v1 + SSE" --> API
  subgraph control
    API[HTTP API<br/>Hono] --> Memory
    Hub[Agent hub] --> Memory
    Hub --> Runs[Runs & job queue]
    API --> Runs
    Memory[Map engine<br/>e5 + sqlite-vec] --> DB[(SQLite)]
    Runs --> DB
  end
```

| Part | Code | What it does |
|---|---|---|
| HTTP API | `src/http/` | Every route in `API_ROUTES`, validated in and out with the shared zod schemas. Serves the dashboard build. |
| Agent hub | `src/ws/hub.ts` | Handshake, heartbeats, durable seq/ack with resume, all `RPC_METHODS`. |
| Map engine | `src/map/` | Screen identity (route prediction → key → e5 cosine → grey zone), transitions, flows, corrections, full rebuild. |
| Memory | `src/memory/` | `recall`, `find_screen`, shortest `route`, claims. |
| Runs | `src/runs/` | Runs, jobs, `JobAssignment`, timeouts, graceful stop. |
| Findings | `src/findings/` | Suspect gate, `FINDING_TRANSITIONS`, known limits, repro jobs and verdicts, dedupe, retry sweep ([docs/findings.md](../../docs/findings.md)). |
| GitHub | `src/github/` | Evidence branch commits (git data API), issues with `raw/<sha>/` images, seen-again comments. |
| Usage | `src/usage/` | `UsageRecord` ingest and the four-chart summary. |

## Before you start

- Node 22 and pnpm (see the repo root `README.md`).
- About 500 MB of disk for the embedder model (multilingual-e5-small, fp32). Control downloads it once on first use into `<data dir>/models`.

## Steps

1. Install the workspace (bash, repo root):

   ```bash
   pnpm install
   ```

2. Load the sample data into a dev database (bash, repo root):

   ```bash
   ROVERQA_DATA_DIR=<DATA_DIR> pnpm --filter @roverqa/control seed
   ```
   - `<DATA_DIR>`: where control keeps its database, blobs and model cache, e.g. `./data`.

   It prints the admin password (`roverqa-dev` unless you pass `--password`), an API token and an agent token.

3. Start control (bash, repo root):

   ```bash
   ROVERQA_DATA_DIR=<DATA_DIR> ROVERQA_DASHBOARD_DIR=<DASHBOARD_DIST> pnpm --filter @roverqa/control start
   ```
   - `<DASHBOARD_DIST>`: the dashboard's build output (`packages/dashboard/dist`). Leave the variable out to run the API only.

## Check it works

```bash
curl -s http://localhost:8640/api/v1/health
```

You should see `{"ok":true,"version":"0.1.0","protocol_version":1}`. Then sign in at `http://localhost:8640/` with the seed password.

## Run it in Docker

1. Build the image with control and the dashboard (bash, repo root):

   ```bash
   docker build -f deploy/control.Dockerfile -t roverqa-control .
   ```

2. Start it (bash):

   ```bash
   docker run -d --name roverqa-control -p 8640:8640 -v roverqa-data:/data -e ROVERQA_ADMIN_PASSWORD=<ADMIN_PASSWORD> -e ROVERQA_ENCRYPTION_KEY=<ENCRYPTION_KEY> roverqa-control
   ```
   - `<ADMIN_PASSWORD>`: the dashboard login.
   - `<ENCRYPTION_KEY>`: any long random string; it encrypts test credentials. Keep it: losing it makes stored credentials unreadable.

3. Optional: load the sample data into the volume first (bash):

   ```bash
   docker run --rm -v roverqa-data:/data roverqa-control node packages/control/dist/cli/seed.js
   ```

Check it works: `curl -s http://localhost:8640/api/v1/health`. The container also has a Docker `HEALTHCHECK` on that URL.

> [!NOTE]
> The first screen identification downloads the e5 model (~470 MB) into `/data/models`. Give the container network access once, or copy a filled `models` folder into the volume.

## Recompute the map

The derived map (screens, transitions, flows, uncertain pairs) can always be rebuilt from raw data:

```bash
ROVERQA_DATA_DIR=<DATA_DIR> pnpm --filter @roverqa/control rebuild-map
```

> [!NOTE]
> The seed loads the fixture's map as-is (same screen ids as the fixture files). `rebuild-map` replaces it with the map control's own matcher derives.

## Run the tests

```bash
pnpm --filter @roverqa/control test
```

The tests use a deterministic hash embedder, so they need no network and no model download. They cover every API route against its contract, a scripted fake agent (`test/fake-agent.ts`) that disconnects and resumes, and rebuild = incremental for the map.

## Troubleshooting

| Error | Fix |
|---|---|
| `ERR_DLOPEN_FAILED` for `better_sqlite3.node` | Run `pnpm rebuild better-sqlite3` (Node version changed since install). |
| First identify takes ~20 s, then is fast | The e5 model is downloading/loading. It is cached in `<DATA_DIR>/models` afterwards. |
| No network on the control host | Copy a filled `<DATA_DIR>/models` from another machine, or use `--embedder hash` for dev only (matching quality drops). |
| `401 login required` with `first_start: true` | No admin password yet: the first `POST /api/v1/auth/login` sets it, or start with `ROVERQA_ADMIN_PASSWORD`. |
| `400 vision endpoint vep_… is not configured` on start run | Add the endpoint in settings (`PATCH /api/v1/settings`) with the id the project's `vision_roles` uses. |
| Agent closes with 4006 `seq gap` | The agent lost part of its buffer. Its next connect resends from `welcome.last_agent_seq`; if it keeps happening, the agent's outbox is corrupt. |
| `503 GitHub token env:GITHUB_TOKEN is not set` on File issue | Set the token variable named in the project's `github.token_ref` for control and restart it. |
| `409 … only confirmed findings can be filed` | Only `confirmed` findings can be filed; wait for the repro job or use Retry repro. |
| Map in the dashboard looks stale after `rebuild-map` | The running server caches the matching state. With the server up, recompute through the API instead: `POST /api/v1/projects/<PROJECT_ID>/map/recompute`. |

## Reference

| Setting | Env var / flag | Default |
|---|---|---|
| Config file (`ControlConfig` JSON) | `ROVERQA_CONFIG` / `--config` | none |
| Data dir (db, blobs, models) | `ROVERQA_DATA_DIR` / `--data-dir` | `./data` |
| Listen host / port | `ROVERQA_HOST`, `ROVERQA_PORT` / `--port` | `0.0.0.0`, `8640` |
| Public URL | `ROVERQA_PUBLIC_URL` | `http://localhost:<port>` |
| Dashboard build dir | `ROVERQA_DASHBOARD_DIR` / `--dashboard-dir` | not served |
| Admin password at first start | `ROVERQA_ADMIN_PASSWORD` | set by the first login |
| Credential encryption key | `ROVERQA_ENCRYPTION_KEY` (via `encryption_key_ref`) | dev key file in the data dir |
| Embedder | `ROVERQA_EMBEDDER` / `--embedder` (`e5`, `hash`) | `e5` |
| claude CLI for the brain check | `ROVERQA_CLAUDE_BIN` | `claude` |
| GitHub token for issues | the variable in `github.token_ref` | `GITHUB_TOKEN` |

Design choices specific to control are listed in [docs/decisions.md](../../docs/decisions.md) (section "Control").
