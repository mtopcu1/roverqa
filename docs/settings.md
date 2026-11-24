# Settings: secrets, masking, health and usage caps

How control keeps secrets, how agents mask credentials in screenshots, and the settings API behind the dashboard's Settings section.

## Secrets

Secrets are API keys and tokens (Claude token, GitHub token, vision API key) that config refers to by name: `secret:NAME`.

| Rule | How |
|---|---|
| Write-only | The API sets, replaces and deletes; it never returns a value, only a masked hint (`••••9f2c`, or `local` for values under 12 characters). |
| Encrypted at rest | AES-256-GCM per value, bound to its row. The key is never in the database. |
| Never logged | Every control log line goes through a redactor that knows every stored value. |
| Never sent to the brain | Claude only sees `{{cred:name}}` references; values are substituted when the agent types. |
| Resolved at the point of use | Control resolves `secret:` refs when it builds a job or runs a check, not before. |

```mermaid
flowchart LR
  Dashboard -- "PUT /settings/secrets/NAME" --> Store[(secrets table<br/>AES-256-GCM)]
  Key[ROVER_SECRET_KEY<br/>env or key file] --> Store
  Store -- "resolve at job start" --> Assign[job.assign<br/>in memory]
  Assign -- WebSocket --> Agent
  Agent -- "env of the claude child only" --> Claude[claude CLI]
  Store -. "values blanked" .-> Outbox[(outbox copy)]
```

> [!WARNING]
> Use test accounts only. Credentials are typed into the app under test and may show up in evidence that lands in a public repo.

### Set up the key

1. Create a key once (bash, on the control host):

   ```bash
   openssl rand -base64 32 > <KEY_FILE> && chmod 600 <KEY_FILE>
   ```
   - `<KEY_FILE>`: a path outside control's data dir, e.g. `/etc/roverqa/secret.key`.

2. Point control at it (bash, before `control start`):

   ```bash
   export ROVER_SECRET_KEY_FILE=<KEY_FILE>
   ```

   Or pass the key itself as `ROVER_SECRET_KEY`. Older setups with `ROVERQA_ENCRYPTION_KEY` keep working.

### Add the Claude token

The brain's token is the secret `CLAUDE_CODE_OAUTH_TOKEN` by default (`brain.oauth_token_ref`). Control sends it to an agent inside the job; the agent sets it in the env of the `claude` child process only and forgets it when the job ends. Hosts need no `claude login`.

1. Create the token on any machine with the claude CLI (bash):

   ```bash
   claude setup-token
   ```

2. Store it in control (bash):

   ```bash
   curl -s -X PUT http://<CONTROL>/api/v1/settings/secrets/CLAUDE_CODE_OAUTH_TOKEN \
     -H "authorization: Bearer <API_TOKEN>" -H 'content-type: application/json' \
     -d '{"value":"<CLAUDE_TOKEN>","kind":"token","description":"claude setup-token"}'
   ```
   - `<CONTROL>`: control's host and port, e.g. `localhost:8640`.
   - `<API_TOKEN>`: an API token from the dashboard (or the dev seed).
   - `<CLAUDE_TOKEN>`: the token from step 1.

If the secret isn't set, agents fall back to their own `CLAUDE_CODE_OAUTH_TOKEN` env var.

### Check it works

```bash
curl -s http://<CONTROL>/api/v1/settings/secrets -H "authorization: Bearer <API_TOKEN>"
```

You should see the secret with `"hint":"••••<last 4>"` and `used_by` listing `Brain (Claude)`. No `value` field, ever.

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
> The vision model still sees the value while Midscene types it: the act instruction carries it, because Midscene types what it is told. Use a local vision server for apps with real-looking credentials.

## System health

Control checks every dependency on start, every 60 s and on demand. Each row has a status (`ok`, `warn`, `fail`, `unknown`), a detail line, a metric and, when something is wrong, a fix you can paste.

| Check | id | What it tests | Typical fix |
|---|---|---|---|
| Control | `control` | Database query, DB and blob sizes, free disk in the data dir | Free disk space |
| Vision | `vision:<endpoint id>` | `/models` reachable, model served, no thinking output, context ≥ 24 000 tokens, locate latency on a small probe image | `vllm serve <MODEL> --max-model-len 32768` |
| Agents | `agents` | Connected agents, heartbeat age | Start an agent |
| Claude token | `brain` | The token secret is set and valid (one short `claude -p` call, at most every 6 h, or 10 min on demand) | `claude setup-token`, then replace the secret |
| Target app | `target:<project id>` | Health URL answers; reset hook configured | `curl -i <URL>` on an agent host |
| GitHub | `github:<project id>` | Token accepted, write access, issues on, expiry (stored on the secret) | New fine-grained token |
| Embedder | `embedder` | One embedding, time per screen | Give control network access once for the model download |

### Check it works

1. Run all checks now (bash):

   ```bash
   curl -s -X POST http://<CONTROL>/api/v1/health/run -H "authorization: Bearer <API_TOKEN>" -H 'content-type: application/json' -d '{}'
   ```

   One row only: `-d '{"check_id":"vision:<ENDPOINT_ID>"}'`.

2. Read the sidebar summary (bash):

   ```bash
   curl -s http://<CONTROL>/api/v1/health/summary -H "authorization: Bearer <API_TOKEN>"
   ```

   You should see `"status":"ok"` and an empty `problems` list once everything is set up.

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

### Set a cap

1. Set the caps you want (bash):

   ```bash
   curl -s -X PATCH http://<CONTROL>/api/v1/settings -H "authorization: Bearer <API_TOKEN>" -H 'content-type: application/json' \
     -d '{"usage_caps":{"pause_fleet_seven_day_pct":60,"no_new_job_five_hour_pct":80,"run_max_agent_hours":<RUN_HOURS>,"day_max_vision_calls":<DAY_CALLS>}}'
   ```
   - `<RUN_HOURS>`: agent-hours one run may use, e.g. `4`. `null` turns it off.
   - `<DAY_CALLS>`: vision calls per UTC day for the whole fleet, e.g. `20000`.

2. Check the state (bash):

   ```bash
   curl -s http://<CONTROL>/api/v1/usage/caps -H "authorization: Bearer <API_TOKEN>"
   ```

   You should see `"state":"ok"`, today's usage and each running run's usage. `GET /api/v1/usage/cap-events` lists every cap reached, with the reason.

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

1. Compare two runs.

   ```bash
   curl -s "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>/run-metrics?run_ids=<RUN_A>,<RUN_B>" \
     -H "authorization: Bearer <API_TOKEN>" | jq '.items[] | {run_id, steps_per_hour, coverage: .coverage.ratio, acts: .acts.success_ratio}'
   ```
   - `<RUN_A>`, `<RUN_B>`: run ids (`run_…`) from **Runs**.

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

## Troubleshooting

| Error | Fix |
|---|---|
| `No secret-store key: control won't start without one.` | Do "Set up the key" above. |
| `The secret-store key does not match the key this database was created with.` | Start with the original key. |
| `secret … can't be decrypted` warning in the log | The value was written with another key or an older format. Set it again. |
| `409 secret … is still used by …` | Change the config that uses it first, or delete with `?force=true`. |
| Vision row: `model produces thinking output` | Serve the instruct variant, or disable thinking on the server. |
| Vision row: `context length not reported` | Ollama doesn't report it: set `OLLAMA_CONTEXT_LENGTH=32768`, then the row stays `warn` (can't verify). |
| Claude token row `unknown`: `no claude CLI on control` | Fine: agents validate the token at job start. Install the claude CLI on control to check it there. |
| Jobs stay `queued`, agents idle | `GET /api/v1/usage/caps`: a cap is active (`state` is `paused` or `no_new_jobs`). Wait for the reset or raise the cap. |
| Run ended with `end_reason: usage_cap` | A run cap was reached; see `GET /api/v1/usage/cap-events` for which one. |
| Agent logs `claude` auth errors | The token expired: run `claude setup-token` again and replace the secret. |
