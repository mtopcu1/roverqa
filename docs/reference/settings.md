# Settings internals: secrets, masking, health, caps, metrics

Reference for contributors, coding agents and anyone scripting control's API. The user guide is [docs/settings.md](../settings.md).

## Secrets

Secrets are API keys and tokens (Claude token, GitHub token, vision API key) that config refers to by name: `secret:NAME`. Config never holds a value. `env:NAME` refs read the process's own environment instead.

| Rule | How |
|---|---|
| Write-only | The API sets, replaces and deletes; it never returns a value, only a masked hint (`••••9f2c`, or `local` for values under 12 characters). |
| Encrypted at rest | AES-256-GCM per value, bound to its row (AAD). The key is never in the database. |
| Never logged | Every control log line goes through a redactor that knows every stored value. |
| Never sent to the brain | Claude only sees `{{cred:name}}` references; values are substituted when the agent types. |
| Resolved at the point of use | Control resolves `secret:` refs when it builds a job or runs a check, not before. |
| Job-scoped on the agent | Values arrive in `job.assign`, stay in memory and are dropped when the job ends. The Claude token goes into the env of the `claude` child only. |

```mermaid
flowchart LR
  Dashboard -- "PUT /settings/secrets/NAME" --> Store[("secrets table<br/>AES-256-GCM")]
  Key["ROVER_SECRET_KEY<br/>env or key file"] --> Store
  Store -- "resolve at job start" --> Assign["job.assign<br/>in memory"]
  Assign -- WebSocket --> Agent
  Agent -- "env of the claude child only" --> Claude[claude CLI]
  Store -. "values blanked" .-> Outbox[("outbox copy")]
```

### Secret-store key

Control looks for the key in this order and refuses to start without one:

| Order | Source |
|---|---|
| 1 | `ROVER_SECRET_KEY` (32 bytes, hex or base64) |
| 2 | `ROVER_SECRET_KEY_FILE` (path to a file holding the key) |
| 3 | The config's `encryption_key_ref`, default `env:ROVERQA_ENCRYPTION_KEY` (what the compose stack sets) |

A key fingerprint stored at first start catches a wrong key on later starts.

### The Claude token

The brain's token is `brain.oauth_token_ref`, default `secret:CLAUDE_CODE_OAUTH_TOKEN`. Hosts need no `claude login`.

> [!NOTE]
> For agents started by hand only: when the secret is not set, the agent falls back to its own `CLAUDE_CODE_OAUTH_TOKEN` env var. The compose stack and agent hosts never use that fallback; keep the token in **Settings → Secrets**.

### The vision key

A vision endpoint's `api_key_ref` is `secret:ROVERQA_VISION_API_KEY` in the compose stack (bootstrap stores `ROVERQA_VISION_API_KEY` there). Control hands it to every agent per job, including agents started on hosts. `env:NAME` works only for agents that have the variable in their own env.

## Credential masking in screenshots

Test credentials (`{{cred:name}}`) are blurred in every screenshot the agent stores, before upload and before any describe call.

| Step | What happens |
|---|---|
| 1 | Midscene reports each atomic sub-step with coordinates. An `Input` whose text was a `{{cred:…}}` value marks a credential field (rect of the located element). |
| 2 | Plan screenshots taken after that sub-step get the field blurred. |
| 3 | Later screenshots keep it blurred until the screen changes a lot (navigation, dHash distance > 10). |
| 4 | Masked images carry `ImageRef.masked: true`. |

Turn masking off per credential with `mask_in_screenshots: false` (not recommended).

> [!NOTE]
> The vision model still sees the value while Midscene types it: the act instruction carries it, because Midscene types what it is told. Use a self-hosted vision server for apps with real-looking credentials.

## System health

Control checks every dependency on start, every 60 s and on demand. Each row has a status (`ok`, `warn`, `fail`, `unknown`), a detail line, a metric and, when something is wrong, a fix you can paste.

| Check | id | What it tests | Typical fix |
|---|---|---|---|
| Control | `control` | Database query, DB and blob sizes, free disk in the data dir | Free disk space |
| Vision | `vision:<endpoint id>` | `/models` reachable, model served, no thinking output, context ≥ 24 000 tokens, a locate probe with the real output cap (2048 tokens), latency | `vllm serve <MODEL> --max-model-len 32768`; top up a hosted account |
| Agents | `agents` | Connected agents, heartbeat age; free host slots count as capacity | Start an agent or add a host |
| Claude token | `brain` | The token secret is set and valid (one short `claude -p` call, at most every 6 h, or 10 min on demand) | `claude setup-token`, then replace the secret |
| Target app | `target:<project id>` | Ready URL answers; reset hook configured | `curl -i <URL>` on an agent host |
| GitHub | `github:<project id>` | Which auth is used (app or personal token); token accepted; the app's permissions (issues and contents: write, metadata: read) or the token's write access and scope; issues on; expiry (a token's is stored on the secret; an app token renews hourly) | Install the app on the repo / fix its permissions / Reconnect; or a new fine-grained token |
| Embedder | `embedder` | One embedding, time per screen | Give control network access once for the model download |

> [!NOTE]
> The target app's URL is often reachable only from inside the agent container. Control then reports `warn` with "not reachable from control"; agents still check it at job start.

## Usage caps

Caps stop Rover from using more than you allow. All are off (`null`) by default except the two account caps.

| Cap (`settings.usage_caps`) | Scope | When reached |
|---|---|---|
| `run_max_agent_hours`, `run_max_claude_pct`, `run_max_vision_calls` | One run | The run stops: queued jobs are cancelled, running jobs finish their step. `end_reason: usage_cap` |
| `day_max_agent_hours`, `day_max_claude_pct`, `day_max_vision_calls` | UTC day, whole fleet | Pause: no new jobs, running jobs finish their step and stop; queued jobs wait for the next day |
| `pause_fleet_seven_day_pct` (default 60) | Claude account, 7-day window | Pause, until the window resets or you raise the cap |
| `no_new_job_five_hour_pct` (default 80) | Claude account, 5-hour window | No new jobs; running jobs go on |

"Claude %" counts points of the account's 7-day percentage, from the limit samples agents report. Samples are account-wide (your other Claude use counts too); a drop means the window reset and isn't counted.

```mermaid
stateDiagram-v2
  [*] --> ok
  ok --> tripped: value ≥ cap (event recorded, live usage.cap)
  tripped --> cleared: value < cap (new day, window reset, cap raised, run ended)
  cleared --> [*]
```

## Run metrics

Each run has one metrics row in SQLite (`run_metrics`). It is written every 3 minutes while the run is active, and once more (`final: true`) when it ends. The dashboard shows it under **Runs → Run metrics** and **Usage → Usage per run**.

| Field | Meaning |
|---|---|
| `coverage` | Screens visited in this run / screens the map knows |
| `area_shares` | Steps per map area, largest first |
| `steps_per_hour` | Steps divided by run time |
| `acts` | Acts verified, failed, unknown; `success_ratio` = verified / acts |
| `picks` | Steering picks: shortlist, random, override (Claude chose its own), free; `override_ratio` |
| `findings` | Reported, suspects, rejected at gate, confirmed, filed, flaky, not reproduced, duplicates, known limits |
| `vision_calls`, `brain`, `vision` | Calls and tokens; cost when known |
| `agent_counters` | Sum of the agents' per-step counters, by name (see [Agent counters](#agent-counters)) |

Compare two runs (bash):

```bash
curl -s "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>/run-metrics?run_ids=<RUN_A>,<RUN_B>" \
  -H "authorization: Bearer <API_TOKEN>" | jq '.items[] | {run_id, steps_per_hour, coverage: .coverage.ratio, acts: .acts.success_ratio}'
```
- `<CONTROL_URL>`, `<API_TOKEN>`, `<PROJECT_ID>`: see [Get an API token](../settings.md#get-an-api-token).
- `<RUN_A>`, `<RUN_B>`: run ids (`run_…`) from **Runs**.

## Agent counters

Agents attach counters to the next step they finish (`Step.result.counters`). Run metrics sum them per run in `agent_counters`. Names are open-ended: a new switch reports itself without a schema change. Runs from older agents have `{}`.

| Counter | Counted when | Switch |
|---|---|---|
| `brain_resets` | The brain's Claude session restarted with a compact brief | `brain.context_reset` |
| `autopilot_steps` | A step ran without waiting for a brain decision | `brain.autopilot_obvious_steps` |
| `describe_calls`, `describe_reused` | A screenshot was described / an identical one reused its description | `vision_cost.skip_identical`, `identical_match` |
| `check_calls`, `check_input_tokens`, `check_crops`, `check_crop_fallbacks` | Suspect-gate symptom checks (vision calls, their input tokens, calls on a crop, crops that fell back to full) | `vision_cost.symptom_decision_on_full` |
| `action_kind.<kind>`, `action_hints` | A kind of action was tried on a screen / the brain got a "not tried here yet" hint | `brain.action_coverage_hints` |
| `describe_clipping`, `describe_low_contrast` | The describer saw clipped content / hard-to-read text | `vision_cost.ask_clipping_contrast` |
| `setup_chain_hints`, `preference_toggles` | The brain got the setup-chain hint / toggled a preference | `brain.setup_chain_hints` |

> [!NOTE]
> A counter appears once the agent change that feeds it is deployed. Until then the setting exists but does nothing.

### Round A switches

All switches are fields of the global settings (`brain`, `vision_cost`). Defaults favour finding quality: the brain-cost switches are off until measured.

| Setting | Default | What it does |
|---|---|---|
| `brain.context_reset.enabled` | `false` | Restart the brain's session with a compact brief |
| `brain.context_reset.after_steps` | `20` | Steps in a session before a restart is due |
| `brain.context_reset.at_area_change` | `true` | Wait for the next step in another area (a natural boundary) |
| `brain.autopilot_obvious_steps` | `false` | Route to an obvious next target without a brain decision |
| `brain.action_coverage_hints` | `true` | Per-screen "not tried here yet" hint on kinds of actions |
| `brain.setup_chain_hints` | `true` | On preference screens: toggle, visit 2–3 screens, toggle back |
| `vision_cost.identical_match` | `pixels` | `pixels`: reuse a description only for a (near-)exact match; `phash`: the older 64-bit hash |
| `vision_cost.identical_max_changed_pixels` | `0` | Pixels allowed to differ for `pixels` |
| `vision_cost.reuse_recent_descriptions` | `4` | Recent described screenshots compared |
| `vision_cost.symptom_decision_on_full` | `true` | Gate and repro ask the symptom question on the full screenshot only. `false`: the older crop-first order |
| `vision_cost.ask_clipping_contrast` | `true` | Describe and symptom prompts ask about clipping and low contrast |

Compare two runs' counters (bash):

```bash
curl -s "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>/run-metrics?run_ids=<RUN_A>,<RUN_B>" \
  -H "authorization: Bearer <API_TOKEN>" | jq '.items[] | {run_id, steps, agent_counters}'
```
- Placeholders: as in [Run metrics](#run-metrics).

## GitHub App

How **Connect GitHub** works inside control. User guide: [github.md](../github.md).

### Stored secrets

Ordinary global secrets: encrypted, write-only, masked in **Settings → Secrets**. Every line of the key is also added to the log redactor, and log fields named `pem` or `private_key` are dropped.

| Secret | Holds |
|---|---|
| `GITHUB_APP_ID` | App id (the JWT issuer) |
| `GITHUB_APP_SLUG` | App URL name; the bot is `<slug>[bot]` |
| `GITHUB_APP_PRIVATE_KEY` | PEM key from the manifest conversion |
| `GITHUB_APP_WEBHOOK_SECRET` | Stored for later; webhooks are off |
| `GITHUB_APP_INSTALLATION_ID` | Recorded by the setup callback, shown in status |

The app's `client_secret` is not stored.

### Which token a request uses

`getGitHubToken(project)` in `packages/control/src/github/token.ts`:

| Order | Source | When |
|---|---|---|
| 1 | Installation token | An app is connected and installed on the repo. `GET /repos/{repo}/installation` (cached 1 h), then `POST /app/installations/{id}/access_tokens` narrowed to that repo. The token is cached until 5 min before it expires; concurrent callers share one mint. |
| 2 | Personal token | `github.token_ref` resolves. If an app is connected but can't serve the repo, the reason is reported as a note and the health check warns. |
| 3 | `503 unavailable` | Neither: "no GitHub credentials for …". |

The issue filer still calls a synchronous `resolveSecret(ref)`. While an app is connected, it gets a placeholder, and the filer's fetch swaps it for the real token (repo taken from the request path) right before the request leaves control. After a `401` it re-mints once.

### Routes

Outside the `/api/v1` contract (two are redirects from github.com). All need an admin session or an API token.

| Method | Path | What |
|---|---|---|
| `POST` | `/api/github/app/manifest` | `{origin, name?, org?, project_id?}` → `{action_url, manifest, state}` |
| `GET` | `/api/github/app/callback` | `?code&state` from GitHub: converts the code (`POST /app-manifests/{code}/conversions`), stores the secrets, redirects to `https://github.com/apps/<slug>/installations/new` |
| `GET` | `/api/github/app/setup` | `?installation_id` from GitHub: checks it with `GET /app/installations/{id}` (or looks it up via `GET /app/installations`), stores it |
| `GET` | `/api/github/app/status` | `?project_id`: `mode` (`app`/`pat`/`none`), the app's bot and links, whether the token reaches the repo |
| `DELETE` | `/api/github/app` | Deletes the app secrets; returns the GitHub link to uninstall |
| `POST` | `/api/github/test-issue` | `{project_id}`: files "Rover QA connection test" and closes it |

`state` is 24 random bytes, bound to the admin session (or API token) that asked, single use, valid 10 minutes, kept in memory. The manifest's `redirect_url` and `setup_url` come from the browser's origin, so localhost and tailnet addresses both work. The manifest asks for `issues: write`, `contents: write` and `metadata: read`, with `public: false` and `hook_attributes.active: false`.

### Webhooks

Off. Label and state sync polls every 10 minutes ([reference/findings.md](findings.md#issue-sync)). Instant sync would need GitHub to reach control at a public URL; that's left for later.

## API

| Method | Path | What |
|---|---|---|
| `GET` | `/api/v1/usage/caps` | Cap state, active caps, today's and each running run's usage |
| `GET` | `/api/v1/usage/cap-events` | Caps reached, newest first |
| `GET` | `/api/v1/runs/{run_id}/metrics` | One run's metrics (computed now if missing or stale) |
| `GET` | `/api/v1/projects/{project_id}/run-metrics` | Metrics of the newest runs; `?run_ids=a,b` to compare |
| `GET` | `/api/v1/health/checks` | Latest result of every check |
| `POST` | `/api/v1/health/run` | Run all checks now, or one (`{"check_id": …}`) |
| `GET` | `/api/v1/health/summary` | Worst status and problem rows (sidebar) |
| `GET` | `/api/v1/settings/secrets` | List: name, kind, hint, age, expiry, `used_by` |
| `PUT` | `/api/v1/settings/secrets/{name}` | Set or replace (`value`, `kind`, `description`, `label`, `expires_at`) |
| `DELETE` | `/api/v1/settings/secrets/{name}` | Delete; `409` while config uses it, unless `?force=true` |
| `GET/PUT/DELETE` | `/api/v1/projects/{project_id}/credentials[/{name}]` | Project test credentials (`{{cred:name}}`) |

The full route table is `API_ROUTES` in `packages/shared/src/api.ts`, also published as `packages/shared/openapi.json`.
