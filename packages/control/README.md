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
| Identity keys | `src/memory/identity.ts` | Area/overlay normalisation (no theme, ids, titles or app name), canonical text. |
| Memory | `src/memory/` | `recall`, `find_screen`, shortest `route` (around broken edges), claims. |
| Steering | `src/steering/` | Element candidates and outcomes, scored shortlist, picks, target claims, session brief, run metrics (spec §21). |
| Runs | `src/runs/` | Runs, jobs, `JobAssignment`, timeouts, graceful stop. |
| Findings | `src/findings/` | Suspect gate, `FINDING_TRANSITIONS`, known limits, repro jobs and verdicts, dedupe, retry sweep ([docs/reference/findings.md](../../docs/reference/findings.md)). |
| GitHub | `src/github/` | Evidence branch commits (git data API), issues with `raw/<sha>/` images, seen-again comments. |
| Usage | `src/usage/` | `UsageRecord` ingest, the four-chart summary and usage caps (per run, per day, account). See [docs/reference/settings.md](../../docs/reference/settings.md#usage-caps). |
| Health | `src/health/` | One check per dependency with fix hints, every 60 s and on demand. See [docs/reference/settings.md](../../docs/reference/settings.md#system-health). |
| Secrets | `src/credentials/` | Write-only secret store (AES-256-GCM), `secret:NAME` resolution at the point of use, log redaction. See [docs/reference/settings.md](../../docs/reference/settings.md#secrets). |

## Before you start

- Node 22 and pnpm (see the repo root `README.md`).
- About 500 MB of disk for the embedder model (multilingual-e5-small, fp32). Control downloads it once on first use into `<data dir>/models`.

## Steps

1. Install the workspace (bash, repo root):

   ```bash
   pnpm install
   ```

2. Create the secret-store key once and keep it outside the data dir (bash):

   ```bash
   export ROVER_SECRET_KEY="$(openssl rand -base64 32)"
   ```

   Control refuses to start without it. Store it somewhere safe: without it the stored secrets can't be read.

3. Load the sample data into a dev database (bash, repo root, same shell):

   ```bash
   ROVERQA_DATA_DIR=<DATA_DIR> pnpm --filter @roverqa/control seed
   ```
   - `<DATA_DIR>`: where control keeps its database, blobs and model cache, e.g. `./data`.

   It prints the admin password (`roverqa-dev` unless you pass `--password`), an API token and an agent token.

4. Start control (bash, repo root, same shell):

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
   docker run -d --name roverqa-control -p 127.0.0.1:8640:8640 -v roverqa-data:/data -e ROVERQA_ADMIN_PASSWORD=<ADMIN_PASSWORD> -e ROVER_SECRET_KEY=<SECRET_KEY> roverqa-control
   ```
   - `<ADMIN_PASSWORD>`: the dashboard login.
   - `<SECRET_KEY>`: output of `openssl rand -base64 32`; it encrypts secrets and test credentials. Keep it: losing it makes them unreadable.

3. Optional: load the sample data into the volume first (bash):

   ```bash
   docker run --rm -v roverqa-data:/data roverqa-control node packages/control/dist/cli/seed.js
   ```

Check it works: `curl -s http://localhost:8640/api/v1/health`. The container also has a Docker `HEALTHCHECK` on that URL.

> [!NOTE]
> The first screen identification downloads the e5 model (~470 MB) into `/data/models`. Give the container network access once, or copy a filled `models` folder into the volume.

## Recompute the map

The derived map (screens, transitions, flows, uncertain pairs) can always be rebuilt from raw data. Stop control first: `rebuild-map` opens the data dir itself, and only one process may use it.

```bash
ROVERQA_DATA_DIR=<DATA_DIR> pnpm --filter @roverqa/control rebuild-map
```

> [!NOTE]
> The seed loads the fixture's map as-is (same screen ids as the fixture files). `rebuild-map` replaces it with the map control's own matcher derives.

## Screen identity keys

Control derives each observation's identity key `(area, kind, overlay)` and canonical text from the stored description. The agent's own key is only a hint. This keeps the map from splitting one screen into several:

| What leaked into names | Example | What control does |
|---|---|---|
| Theme | `Tasks (dark mode)` | Drops theme words (dark, light, theme, mode, ...) |
| Record ids and titles | `Edit WEB-1`, `Edit task: Write copy` | Drops tokens with digits, quoted text, and everything after `:` or ` - ` |
| The app's own name as the area | `Sample App` | Falls back to the selected nav item, then the title |
| Scroll position | a scrolled list described as a dashboard | A scrolled observation is predicted to stay on the previous screen; area and overlay must agree |

When these rules change, `IDENTITY_VERSION` in `src/memory/identity.ts` goes up. On start, control re-derives the keys of older observations and rebuilds the affected maps. Nothing raw is lost: the derived map is recomputable.

Check it worked after an upgrade:

```bash
ROVERQA_DATA_DIR=<DATA_DIR> pnpm --filter @roverqa/control rebuild-map
```

The printed `screens` count drops when the old map had theme, id or scroll splits.

## Steering

Control decides where to explore next: it returns a short list of scored targets, and Claude picks one or overrides it with its own reason. Scores, hard limits, picks and run metrics: [docs/reference/steering.md](../../docs/reference/steering.md).

## Run the tests

```bash
pnpm --filter @roverqa/control test
```

The tests use a deterministic hash embedder, so they need no network and no model download. They cover every API route against its contract, a scripted fake agent (`test/fake-agent.ts`) that disconnects and resumes, rebuild = incremental for the map, and steering: frontier scoring on synthetic maps, the diversity brake, claims with three agents, routes around broken edges, and a simulated exploration of a synthetic app (`test/steering-sim.test.ts`, steered vs random clicks).

## Troubleshooting

| Error | Fix |
|---|---|
| `No secret-store key: control won't start without one.` | Set `ROVER_SECRET_KEY` (`openssl rand -base64 32`) or `ROVER_SECRET_KEY_FILE`. |
| `The secret-store key does not match the key this database was created with.` | Start with the original key. A new key can't read the stored secrets. |
| `409 secret … is still used by …` on delete | Point that config at another secret first, or delete with `?force=true`. |
| `ERR_DLOPEN_FAILED` for `better_sqlite3.node` | Run `pnpm rebuild better-sqlite3` (Node version changed since install). |
| First identify takes ~20 s, then is fast | The e5 model is downloading/loading. It is cached in `<DATA_DIR>/models` afterwards. |
| No network on the control host | Copy a filled `<DATA_DIR>/models` from another machine, or use `--embedder hash` for dev only (matching quality drops). |
| Shortlist is empty and `free_exploration.offered` is true | Memory has no open exits: the agent's describe calls don't list `elements` yet (describe v1), or every element was tried. |
| `brake` is set on every shortlist | One area holds more than 25 % of this agent's steps; the shortlist sends it elsewhere until the share drops. |
| Log line `identity keys re-derived` on start | Expected once after an upgrade that changed `IDENTITY_VERSION`; the map was rebuilt. |
| `401 login required` with `first_start: true` | No admin password yet: the first `POST /api/v1/auth/login` sets it, or start with `ROVERQA_ADMIN_PASSWORD`. |
| `400 vision endpoint vep_… is not configured` on start run | Add the endpoint in **Settings → Vision models** (or `PATCH /api/v1/settings`) with the id the project's `vision_roles` uses. |
| Agent closes with 4006 `seq gap` | The agent lost part of its buffer. Its next connect resends from `welcome.last_agent_seq`; if it keeps happening, the agent's outbox is corrupt. |
| `503 GitHub token … is not set` on File issue | Add the secret named in the project's `github.token_ref` (the dashboard uses `secret:GITHUB_TOKEN`) in **Settings → Secrets**. An `env:` ref needs the variable on control and a restart. |
| `409 … only confirmed findings can be filed` | Only `confirmed` findings can be filed; wait for the repro job or use Retry repro. |
| `rebuild-map` exits with `data dir <DIR> is in use by another control process` | `rebuild-map` needs control stopped. Stop control first, or keep it running and recompute through the API instead: `POST /api/v1/projects/<PROJECT_ID>/map/recompute`. |
| `rebuild-map` exits with `project <PROJECT_ID> not found; known: …` | Use one of the project ids the line lists, or leave out `--project` to rebuild every project. |

## Reference

| Setting | Env var / flag | Default |
|---|---|---|
| Config file (`ControlConfig` JSON) | `ROVERQA_CONFIG` / `--config` | none |
| Data dir (db, blobs, models) | `ROVERQA_DATA_DIR` / `--data-dir` | `./data` |
| Listen host / port | `ROVERQA_HOST`, `ROVERQA_PORT` / `--port` | `0.0.0.0`, `8640` |
| Public URL | `ROVERQA_PUBLIC_URL` | `http://localhost:<port>` |
| Dashboard build dir | `ROVERQA_DASHBOARD_DIR` / `--dashboard-dir` | not served |
| Admin password at first start | `ROVERQA_ADMIN_PASSWORD` | set by the first login |
| Secret-store key (32 bytes, hex or base64) | `ROVER_SECRET_KEY`, or a file via `ROVER_SECRET_KEY_FILE`; or the config's `encryption_key_ref` (default `env:ROVERQA_ENCRYPTION_KEY`, what the compose stack sets) | none: control refuses to start |
| Embedder | `ROVERQA_EMBEDDER` / `--embedder` (`e5`, `hash`) | `e5` |
| claude CLI for the brain check | `ROVERQA_CLAUDE_BIN` | `claude` |
| GitHub token for issues | the ref in `github.token_ref` | `env:GITHUB_TOKEN` (the dashboard sets `secret:GITHUB_TOKEN`) |

Design choices specific to control are listed in [docs/reference/decisions.md](../../docs/reference/decisions.md) (section "Control").
