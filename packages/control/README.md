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
| Findings | `src/findings/` | Suspect gate, `FINDING_TRANSITIONS`, known limits, repro jobs and verdicts, dedupe, retry sweep ([docs/findings.md](../../docs/findings.md)). |
| GitHub | `src/github/` | Evidence branch commits (git data API), issues with `raw/<sha>/` images, seen-again comments. |
| Usage | `src/usage/` | `UsageRecord` ingest, the four-chart summary and usage caps (per run, per day, account). See [docs/settings.md](../../docs/settings.md#usage-caps). |
| Health | `src/health/` | One check per dependency with fix hints, every 60 s and on demand. See [docs/settings.md](../../docs/settings.md#system-health). |
| Secrets | `src/credentials/` | Write-only secret store (AES-256-GCM), `secret:NAME` resolution at the point of use, log redaction. See [docs/settings.md](../../docs/settings.md). |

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
   docker run -d --name roverqa-control -p 8640:8640 -v roverqa-data:/data -e ROVERQA_ADMIN_PASSWORD=<ADMIN_PASSWORD> -e ROVER_SECRET_KEY=<SECRET_KEY> roverqa-control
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

The derived map (screens, transitions, flows, uncertain pairs) can always be rebuilt from raw data:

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

Control knows where to explore next. Code grounds the data, Claude judges: control returns a short list of scored targets, Claude picks one or overrides it with its own reason.

```mermaid
flowchart LR
  D[describe v2<br/>elements + confidence] --> C[element candidates<br/>per screen]
  O[element.outcome<br/>exit / local / inert / dead] --> C
  C --> F[frontier scoring]
  F --> S[steer.shortlist<br/>~5 targets + reasons]
  S --> P[steer.pick<br/>shortlist / random / override / free]
  P --> L[target claim<br/>lease, renewed]
  P --> R[memory.route<br/>replayable path]
```

| Score part | Effect |
|---|---|
| Untried element, by type | links, tabs, rows and menu items rank first; inputs and toggles last (the arrival checklist covers them) |
| Interactivity confidence | high > medium > low; medium/low are offered as `hover` checks first |
| Few visits to the screen | `0.6 / (1 + visits)` |
| Changed in this build, persona fit, seed-map hint | bonus each |
| Same control elsewhere | a nav link known to lead to X ranks down; a control that did nothing on a sibling screen ranks down; one that opened a screen elsewhere ranks up |
| Distance | a step per hop from the current screen |
| Claimed by another agent | the exact target is never offered; a claimed area ranks down |

Hard limits stay in code:

| Rule | Default | Where |
|---|---|---|
| Diversity brake: an area above this share of the agent's steps is left out of the shortlist | 25 % after 20 steps | `DEFAULT_FRONTIER.brake_share`, `brake_min_steps` |
| Random share: slots drawn score-weighted at random | the run's discovery `randomness` | `DiscoveryMode.randomness` |
| Free exploration offered | every 10th shortlist, or when nothing is open | `SteeringOptions.free_every` |
| Target lease | `timeouts.claim_lease_ms`, renewed by `claim.renew` | settings |

Run metrics (coverage, area shares, picks and findings per pick type) come with `GET /api/v1/runs/{run_id}` as `run.steering`.

Check it works (bash, with a running control and an API token):

```bash
curl -s -H "Authorization: Bearer <API_TOKEN>" http://localhost:8640/api/v1/runs/<RUN_ID> | jq .run.steering.coverage
```
- `<API_TOKEN>`: from the seed output or the dashboard.
- `<RUN_ID>`: a run id from `GET /api/v1/projects/<PROJECT_ID>/runs`.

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
| Secret-store key (32 bytes, hex or base64) | `ROVER_SECRET_KEY`, or a file via `ROVER_SECRET_KEY_FILE`; older setups: `ROVERQA_ENCRYPTION_KEY` (via `encryption_key_ref`) | none: control refuses to start |
| Embedder | `ROVERQA_EMBEDDER` / `--embedder` (`e5`, `hash`) | `e5` |
| claude CLI for the brain check | `ROVERQA_CLAUDE_BIN` | `claude` |
| GitHub token for issues | the variable in `github.token_ref` | `GITHUB_TOKEN` |

Design choices specific to control are listed in [docs/decisions.md](../../docs/decisions.md) (section "Control").
