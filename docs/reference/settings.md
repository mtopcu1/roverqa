# Settings internals: secrets, masking, health, caps, metrics

Reference for contributors, coding agents and anyone scripting control's API. The user guide is [docs/settings.md](../settings.md).

## Secrets

Secrets are API keys and tokens (Claude token, GitHub token, vision API key) that config refers to by name: `secret:NAME`. Config never holds a value. `env:NAME` refs read the process's own environment instead. A variable that is set but empty counts as unset, on control and on agents alike.

| Rule | How |
|---|---|
| Write-only | The API sets, replaces and deletes; it never returns a value, only a masked hint (`••••9f2c`, or `local` for values under 12 characters). |
| Encrypted at rest | AES-256-GCM per value, bound to its row (AAD). The key is never in the database. |
| Never logged | Every control log line goes through a redactor that knows every stored value. |
| Never sent to the brain | Claude only sees `{{cred:name}}` references; values are substituted when the agent types. A value the app shows back is replaced too ([below](#credential-values-the-app-shows-back)). |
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

## Credentials are typed only into the sign-in form

An act, route hop or repro step that would type a `{{cred:name}}` first checks that the screen is the sign-in form. Anywhere else it is refused before anything is typed.

| Where | Check |
|---|---|
| Agent `act` and `route_to` hops | The screen is described as `auth` (or titled sign-in / log-in). Otherwise one yes/no vision question; anything but "yes" refuses. |
| Repro sign-in preamble | None: it runs right after the app reset, on the fresh app. |
| Other repro steps | One yes/no vision question; anything but "yes" breaks the attempt there. |

## Credential masking in screenshots

Test credentials (`{{cred:name}}`) are blurred in every screenshot the agent stores, before upload and before any vision call. This covers discovery and mission sessions and every repro attempt (replayed steps, AI steps and the brain-guided fallback).

| Step | What happens |
|---|---|
| 1 | Midscene reports each atomic sub-step with coordinates. An `Input` whose text was a `{{cred:…}}` value marks a credential field (rect of the located element). A replayed recorded `Input` marks the field where it types. |
| 2 | Plan screenshots taken after that sub-step get the field blurred. |
| 3 | Later screenshots keep it blurred while they show the screen it was typed on (dHash distance ≤ 10). Another screen isn't blurred; the field is blurred again when its screen comes back (a dialog closed). |
| 4 | Masked images carry `ImageRef.masked: true`. |

Turn masking off per credential with `mask_in_screenshots: false` (not recommended).

> [!NOTE]
> The vision model still sees the value while Midscene types it: the act instruction carries it, because Midscene types what it is told. Use a self-hosted vision server for apps with real-looking credentials.

## Credential values the app shows back

An app can show a credential value again: a search page that repeats the query, a profile with an API key, an error that echoes the input. The agent replaces each value with its `{{cred:name}}` reference before the text leaves it.

| Text | Where it would go |
|---|---|
| Every free-text field of the vision description (title, areas, controls, anomalies, element labels, counters) | Observations and their canonical text, the map, screen matching, the brain |
| Step `instruction`, `brain_thought`, result `summary` / `error` and the act check's note | The live feed and the run history |
| The suspect gate's explanations | Findings and the issue text |
| Every tool reply to Claude, errors included | The brain |

Text the app or the vision model said is masked from 4 characters: shorter values would match unrelated words and counters. Text the agent wrote is masked at any length: a step's instruction and Claude's thought, a suspect report, and everything Midscene reports about an act (typed text, thoughts, locate prompts, errors, the summary). Code: `agent/src/masking/credentials.ts`.

What goes to GitHub doesn't name the credentials either: control replaces every `{{cred:name}}` reference with `‹secret›` in the issue title and body, its comments, the evidence files and commit messages, and the repro PDF (`maskFinding` in `control/src/github/evidence.ts`).

> [!NOTE]
> The screenshots themselves still show a value the app displays outside the field it was typed into. Use test accounts only.

## System health

Control checks every dependency on start, every 60 s and on demand. Each row has a status (`ok`, `warn`, `fail`, `unknown`), a detail line, a metric and, when something is wrong, a fix you can paste.

| Check | id | What it tests | Typical fix |
|---|---|---|---|
| Control | `control` | Database query, DB and blob sizes, free disk in the data dir (`warn` under 1 GB, `fail` under 200 MB), blob storage against `ROVERQA_BLOB_QUOTA_GB` (`warn` from 90 %), blob uploads refused (`507`) in the last 10 min, failing periodic tasks | Free disk space, or raise `ROVERQA_BLOB_QUOTA_GB` |
| Vision | `vision:<endpoint id>` | `/models` reachable, model served, context ≥ 24 576 tokens (`MIN_VISION_CONTEXT_TOKENS`): every run. The paid calls (a chat call that checks for thinking output, a locate probe with the real output cap of 2048 tokens, latency) run on demand and when the endpoint's base URL, model or key reference changes; otherwise at most once an hour (`VISION_PAID_PERIODIC_MS`), or after 10 min when the last probe was not `ok`. A job's vision calls through the endpoint within the hour stand in for the probe. A write to the key's secret (matched by secret name) drops the stored probe. The paid calls are stored as usage records (purpose `health_check`, no project) and show in **Usage** (`health_calls`) and in the day vision-call cap | `vllm serve <MODEL> --max-model-len 32768`; top up a hosted account |
| Agents | `agents` | Connected agents, heartbeat age (`warn` after 2 intervals); free host slots count as capacity; a running job with no step for 10 min. A job that ended with `Claude CLI not found …` turns the row `fail` until an agent makes a step | Start an agent or add a host; add the Claude CLI to the agent image or set `ROVERQA_CLAUDE_BIN` |
| Hosts | `hosts` | Enrolled hosts online, free slots; `warn` when some hosts are not online, `fail` when none is | The host's own problem and fix, or the host menu in **Settings → Agents & hosts** |
| Claude token | `brain` | The token secret is set and valid (one short `claude -p` call, at most every hour, or 10 min on demand, when control has the `claude` CLI; the shipped control image has none, so the row reads "not validated (no claude CLI on control; agents validate it at job start)"). The result is kept per token reference; a write to that secret clears it. A job that fails with `Claude token missing or invalid` turns the row `fail` until a job makes a step or the secret changes. A job stopped by `Claude usage limit reached` or `Claude rate limit or overload` turns it `warn` until the reset (1 h without a reset time, 15 min for an overload) | `claude setup-token`, then replace the secret |
| Target app | `target:net:<app>` or `target:inside:<app>`, one per app (scheme, host and port) | Whether the hosts reach the app from where the agents run, and whether an agent reached it at job start ([app health](hosts.md#app-health)). The row says who checked it and when, and which projects use the app. With no host report, control looks itself and never turns the row `warn` or `fail`. A project that loads no URL (a desktop window) keeps a `target:<project id>` row | `curl -i <URL>` on the failing host, from the agent network |
| GitHub | `github:<project id>` | Which auth is used (app or personal token); token accepted; the app's permissions (issues and contents: write, metadata: read) or the token's write access and scope; issues on; expiry (a token's is stored on the secret; an app token renews hourly) | Install the app on the repo / fix its permissions / Reconnect; or a new fine-grained token |
| Embedder | `embedder` | One embedding, time per screen | Give control network access once for the model download |
| Engine | `engine` | Only while an engine is enabled ([engine contract](engine-contract.md#settings)). Control says hello and asks `GET /health`: the engine's own status (`degraded` is `warn`). `fail` when its token reference resolves to nothing, the engine doesn't answer, or the two share no contract version | Add the token secret, start the engine, or turn the engine off |
| Warm pool | `hosts:warm` | Only while a host is added. Each online host's warm containers per project (`ROVERQA_WARM_APPS`): ready, booting, the share of jobs that took a warm one (hit rate) and the 95th percentile time to claim one. `ok` with the pool off (size 0). `warn` when a pool that has run jobs has nothing ready or booting. `unknown` with no host online, or a supervisor too old to report its pool | Check the supervisor log on that host; see [warm containers](../app-modes.md#troubleshooting-warm-containers) |
| Engine · perception | `engine:perception` | Only while an engine is enabled. The `perception` part of the engine's `GET /health`; perception runs on the engine's CPU. `degraded` is `warn`, `down` is `fail`. `unknown` when the engine lists no parts | Check the engine logs for its perception workers |
| Engine · contract | `engine:contract` | The contract version control and the engine agreed on at hello. `fail` when they share none | Upgrade the engine or control |
| Engine · capabilities | `engine:capabilities` | What the engine offers of what control uses, for example `usage` (perception CPU time for the Overview). Always `ok`: control does without the rest | Nothing: update the engine to get the missing features |

> [!NOTE]
> **Settings → Vision models** → **Test connection** and the setup wizard's Claude token check run these same checks and update their rows here. They give the same verdict: an unset token is a warning, a rejected one fails.

The three **Engine ·** rows and the **Engine** row share one probe: **Test all**, or **Test** on any of them, asks the engine once. When the engine doesn't answer, the part rows are `unknown` and the **Engine** row says why.

> [!NOTE]
> The target app's URL is often reachable only from the agents' network or inside the agent container. Control can't reach it then, so the hosts check it and report. Until one has, the row is `unknown` with "no host checked it yet", not a warning.

### All health checks

Every check in control's registry (`HealthService.defs()`) and the fix hints its code can return. `<ENDPOINT_ID>` and `<PROJECT_ID>` stand for each vision endpoint and project.

<!-- generated:health-checks:start -->
<!-- Generated by `pnpm docs:gen` from the code. Don't edit by hand. -->

| Check | id | Kind | Function | Fix hints (when warn or fail) |
|---|---|---|---|---|
| `Control` | `control` | `control` | `checkControl` | `docker compose restart control`<br>`du -sh <DATA_DIR>/*   # the data volume is full: free space or move the data dir to a bigger disk`<br>`docker compose logs control \| grep "periodic task failed"   # the error and its cause`<br>`set ROVERQA_BLOB_QUOTA_GB higher in deploy/.env, then: docker compose -f deploy/docker-compose.yml up -d`<br>`du -sh <DATA_DIR>/*   # free disk space on the data volume, or lower ROVERQA_BLOB_MIN_FREE_GB in deploy/.env`<br>`du -sh <DATA_DIR>/*   # then free space or move the data dir to a bigger disk` |
| `Vision · <ENDPOINT_NAME>` | `vision:<ENDPOINT_ID>` | `vision` | `checkVision` | `Nothing to do: new jobs wait until fewer than Max parallel run. Raise Max parallel in Settings → Vision models if the server can take more.`<br>`vllm serve <MODEL> --max-model-len 32768   # Ollama: OLLAMA_CONTEXT_LENGTH=32768`<br>`Serve the instruct (non-thinking) variant of the model, e.g. <MODEL>`<br>`The server is slow or busy: check its GPU load, or lower max parallel agents for this endpoint`<br>`Replace the secret <NAME> in Settings → Secrets with a valid key`<br>`Set <NAME> in control's environment and restart control, or switch the ref to secret:<NAME>`<br>`vllm serve <MODEL> --max-model-len 32768   # or fix the model name in Settings → Vision models`<br>`curl -s <BASE>/models   # start the vision server, or fix the base URL` |
| `Agents` | `agents` | `agents` | `checkAgents` | `Open Hosts and check the host menu.`<br>`Every online host is full or its agents have not connected yet: open Hosts, raise Max agents or wait for a job to end.` |
| `Hosts` | `hosts` | `hosts` | `checkHosts` | — |
| `Claude token` | `brain` | `brain` | `checkBrainToken` | `claude setup-token   # then add it in Settings → Secrets as CLAUDE_CODE_OAUTH_TOKEN`<br>`Store the token as a control secret: claude setup-token   # then add it in Settings → Secrets as CLAUDE_CODE_OAUTH_TOKEN` |
| `Target app · <HOST>:<PORT>` | `target:net:http://<HOST>:<PORT>` | `target` | `checkApp` | `Set target.reset_command to a script that wipes the app data for <NAMES> (Settings → Target app)`<br>`Open the app as a new session sees it: it shows a blank page or a start screen the project does not know`<br>`curl -i <URL>   # on that host, from the agent network: docs/reference/hosts.md#app-health`<br>`Add a host or update its supervisor (Hosts): hosts check the app from where the agents run` |
| `Target app · <PROJECT_NAME>` | `target:<PROJECT_ID>` | `target` | `checkTarget` | `Set target.reset_command to a script that wipes the app data (Settings → Target app)` |
| `GitHub · <PROJECT_NAME>` | `github:<PROJECT_ID>` | `github` | `checkGitHub` | `Connect GitHub in Settings → GitHub & issues, or create a fine-grained token with Issues and Contents: read/write on the issue repo, then replace the secret <NAME> in Settings → Secrets with it`<br>`Connect GitHub in Settings → GitHub & issues, or create a fine-grained token with Issues and Contents: read/write on the issue repo, then set <NAME> in control's environment and restart control`<br>`Install the app on <REPO> (https://github.com/apps/<SLUG>/installations/new) and allow Issues: write, Contents: write; or Reconnect in Settings → GitHub & issues`<br>`curl -sI <GITHUB_API>` |
| `Embedder` | `embedder` | `embedder` | `checkEmbedder` | — |
| `Warm pool` | `hosts:warm` | `hosts` | `checkWarmPool` | `` See the supervisor log on that host (`warm container` lines): its warm containers keep failing their readiness check `` |
| `Engine` | `engine` | `engine` | `checkEngine` | `curl -sS <ORIGIN>/engine/v1/health -H "authorization: Bearer $TOKEN"   # check the engine runs and control can reach it. To hide this row, turn the engine off (unset ROVERQA_ENGINE_URL, or engine.enabled: false in the config file) and restart control`<br>`Upgrade the engine or control so they share a contract version. To hide this row, turn the engine off (unset ROVERQA_ENGINE_URL, or engine.enabled: false in the config file) and restart control`<br>`See the engine's own logs. To hide this row, turn the engine off (unset ROVERQA_ENGINE_URL, or engine.enabled: false in the config file) and restart control`<br>`Settings → Secrets → add <NAME> (the engine's token)` |
| `Engine · perception` | `engine:perception` | `engine` | `checkPerception` | `Check the engine logs for its perception workers` |
| `Engine · contract` | `engine:contract` | `engine` | `checkContract` | `Upgrade the engine or control so they share a contract version. To hide this row, turn the engine off (unset ROVERQA_ENGINE_URL, or engine.enabled: false in the config file) and restart control` |
| `Engine · capabilities` | `engine:capabilities` | `engine` | `checkCapabilities` | — |

<!-- generated:health-checks:end -->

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

Verification goes on after a run ends. A final row is computed again on the next read when its inputs changed since: usage of the run's jobs or of its findings' verification jobs, finding status changes, or verification jobs ending (`inputs_mark`).

Usage counts the run's own jobs and the verification jobs of the run's findings. Brain usage is one record per Claude part. A part cut off at the job's deadline, or by a stop, sends no totals: its record adds up the usage of its messages and has no cost.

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

### All run metrics fields

From the `RunMetrics` schema in `packages/shared/src/model/runs.ts`.

<!-- generated:run-metrics:start -->
<!-- Generated by `pnpm docs:gen` from the code. Don't edit by hand. -->

| Field | Type |
|---|---|
| `acts.failed` | `integer` |
| `acts.success_ratio` | `number` |
| `acts.total` | `integer` |
| `acts.unknown` | `integer` |
| `acts.verified` | `integer` |
| `agent_counters` | `record<integer>` |
| `area_shares[].area` | `string` |
| `area_shares[].share` | `number` |
| `area_shares[].steps` | `integer` |
| `assignments.executed` | `integer` |
| `assignments.follow_rate` | `number \| null` |
| `assignments.open` | `integer` |
| `assignments.skipped` | `integer` |
| `assignments.skipped_by` | `record<integer>` |
| `brain.cache_read_tokens` | `integer` |
| `brain.cache_write_tokens` | `integer` |
| `brain.calls` | `integer` |
| `brain.cost_usd` | `number \| null` |
| `brain.input_tokens` | `integer` |
| `brain.output_tokens` | `integer` |
| `computed_at` | `string (date-time)` |
| `coverage.ratio` | `number` |
| `coverage.screens_known` | `integer` |
| `coverage.screens_visited` | `integer` |
| `duration_ms` | `integer` |
| `final` | `boolean` |
| `findings.confirmed` | `integer` |
| `findings.duplicates` | `integer` |
| `findings.filed` | `integer` |
| `findings.flaky` | `integer` |
| `findings.known_limits` | `integer` |
| `findings.not_reproduced` | `integer` |
| `findings.rejected_at_gate` | `integer` |
| `findings.reported` | `integer` |
| `findings.suspects` | `integer` |
| `picks.assigned` | `integer` |
| `picks.executed` | `integer` |
| `picks.follow_rate` | `number` |
| `picks.free` | `integer` |
| `picks.random` | `integer` |
| `picks.skipped` | `integer` |
| `project_id` | `string` |
| `repro_layers.analysed` | `integer` |
| `repro_layers.avg_steps_after` | `number` |
| `repro_layers.avg_steps_before` | `number` |
| `repro_layers.direct` | `integer` |
| `repro_layers.findings[].finding_id` | `string` |
| `repro_layers.findings[].layer` | `"direct" \| "recorded" \| "inferred" \| "unexplained" \| null` |
| `repro_layers.findings[].replays` | `integer` |
| `repro_layers.findings[].steps_after` | `integer` |
| `repro_layers.findings[].steps_before` | `integer` |
| `repro_layers.flaky` | `integer` |
| `repro_layers.inferred` | `integer` |
| `repro_layers.not_analysed` | `integer` |
| `repro_layers.pending` | `integer` |
| `repro_layers.recorded` | `integer` |
| `repro_layers.replays` | `integer` |
| `repro_layers.unexplained` | `integer` |
| `run_id` | `string` |
| `steps` | `integer` |
| `steps_per_hour` | `number` |
| `vision.cache_read_tokens` | `integer` |
| `vision.cache_write_tokens` | `integer` |
| `vision.calls` | `integer` |
| `vision.cost_usd` | `number \| null` |
| `vision.input_tokens` | `integer` |
| `vision.output_tokens` | `integer` |
| `vision_calls` | `integer` |

<!-- generated:run-metrics:end -->

## Agent counters

Agents attach counters to the next step they finish (`Step.result.counters`). Run metrics sum them per run in `agent_counters`. Names are open-ended: a new switch reports itself without a schema change. Runs from older agents have `{}`.

| Counter | Counted when | Switch |
|---|---|---|
| `brain_resets` | The brain's Claude session restarted with a compact brief | `brain.context_reset` |
| `assignment_refusals` | An act that neither executed the assigned target nor was its one follow-up was refused | always (discovery) |
| `describe_calls`, `describe_reused` | A screenshot was described / an identical one reused its description | `vision_cost.skip_identical`, `identical_match` |
| `check_calls`, `check_input_tokens`, `check_crops`, `check_crop_fallbacks` | Suspect-gate symptom checks (vision calls, their input tokens, calls on a crop, crops that fell back to full) | `vision_cost.symptom_decision_on_full` |
| `action_kind.<kind>`, `action_hints` | A kind of action was tried on a screen / the brain got a "not tried here yet" hint | `brain.action_coverage_hints` |
| `describe_clipping`, `describe_low_contrast`, `check_clipping`, `check_low_contrast` | The describer / a suspect-gate check saw clipped content or hard-to-read text | `vision_cost.ask_clipping_contrast` |
| `setup_chain_hints`, `preference_toggles` | The brain got the setup-chain hint / toggled a preference | `brain.setup_chain_hints` |

### Round A switches

All switches are fields of the global settings (`brain`, `vision_cost`). Defaults favour finding quality: the brain-cost switches are off until measured.

| Setting | Default | What it does |
|---|---|---|
| `brain.context_reset.enabled` | `false` | Restart the brain's session with a compact brief |
| `brain.context_reset.after_steps` | `20` | Steps in a session before a restart is due |
| `brain.context_reset.at_area_change` | `true` | Wait for the next step in another area (a natural boundary) |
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

## All settings

Every field of the global settings (`GET /api/v1/settings`, **Settings** in the dashboard) with its default, from the `Settings` schema in `packages/shared/src/api.ts`.

<!-- generated:settings:start -->
<!-- Generated by `pnpm docs:gen` from the code. Don't edit by hand. -->

| Setting | Type | Default |
|---|---|---|
| `brain.action_coverage_hints` | `boolean` | `true` |
| `brain.context_reset.after_steps` | `integer` | `20` |
| `brain.context_reset.at_area_change` | `boolean` | `true` |
| `brain.context_reset.enabled` | `boolean` | `false` |
| `brain.context_window_tokens` | `integer` | `200000` |
| `brain.continuation.max_idle_continuations` | `integer` | `3` |
| `brain.continuation.mode` | `"resume" \| "stop_hook"` | `"resume"` |
| `brain.continuation.prompt` | `string` | `"Continue. Use the tools; do not stop until the mission is done or you are told to stop."` |
| `brain.kind` | `"claude-code-cli"` | `"claude-code-cli"` |
| `brain.model` | `string` | `"sonnet"` |
| `brain.oauth_token_ref` | `string` | `"secret:CLAUDE_CODE_OAUTH_TOKEN"` |
| `brain.session_cutoff_tokens` | `integer` | `170000` |
| `brain.setup_chain_hints` | `boolean` | `true` |
| `embedder.cross_area_penalty` | `number` | `0.005` |
| `embedder.dims` | `integer` | `384` |
| `embedder.flow_intent_threshold` | `number` | `0.95` |
| `embedder.grey_zone_candidates` | `integer` | `4` |
| `embedder.grey_zone_floor` | `number` | `0.97` |
| `embedder.match_threshold` | `number` | `0.985` |
| `embedder.model` | `string` | `"Xenova/multilingual-e5-small"` |
| `embedder.visual_doubt_floor` | `number` | `0.5` |
| `embedder.visual_match_threshold` | `number` | `0.7` |
| `findings.dedupe_recent_closed_days` | `integer` | `30` |
| `findings.dedupe_threshold` | `number` | `0.92` |
| `findings.drop_after_unconfirmed_attempts` | `integer` | `4` |
| `findings.known_limit_threshold` | `number` | `0.9` |
| `findings.repro_attempts` | `integer` | `3` |
| `findings.repro_confirm_min` | `integer` | `2` |
| `findings.repro_layers.enabled` | `boolean` | `true` |
| `findings.repro_layers.inferred` | `boolean` | `true` |
| `findings.repro_layers.max_candidates` | `integer` | `2` |
| `findings.repro_layers.max_hypotheses` | `integer` | `3` |
| `findings.retry_unconfirmed_after_hours` | `number` | `24` |
| `findings.seen_again_throttle_hours` | `number` | `24` |
| `findings.timing_max_host_load` | `number` | `1` |
| `timeouts.act_ms` | `integer` | `180000` |
| `timeouts.act_replan_limit` | `integer` | `8` |
| `timeouts.app_ready_ms` | `integer` | `120000` |
| `timeouts.claim_lease_ms` | `integer` | `600000` |
| `timeouts.grace_ms` | `integer` | `3000` |
| `timeouts.heartbeat_ms` | `integer` | `15000` |
| `timeouts.settle_ms` | `integer` | `600` |
| `timeouts.slow_response_ms` | `integer` | `1000` |
| `timeouts.stop_grace_ms` | `integer` | `60000` |
| `usage_caps.day_max_agent_hours` | `number \| null` | `null` |
| `usage_caps.day_max_claude_pct` | `number \| null` | `null` |
| `usage_caps.day_max_vision_calls` | `integer \| null` | `null` |
| `usage_caps.no_new_job_five_hour_pct` | `number` | `80` |
| `usage_caps.pause_fleet_seven_day_pct` | `number` | `60` |
| `usage_caps.run_max_agent_hours` | `number \| null` | `null` |
| `usage_caps.run_max_claude_pct` | `number \| null` | `null` |
| `usage_caps.run_max_vision_calls` | `integer \| null` | `null` |
| `vision_cost.ask_clipping_contrast` | `boolean` | `true` |
| `vision_cost.crop_when_region_known` | `boolean` | `true` |
| `vision_cost.describe_temperature` | `number` | `0` |
| `vision_cost.identical_match` | `"pixels" \| "phash"` | `"pixels"` |
| `vision_cost.identical_max_changed_pixels` | `integer` | `0` |
| `vision_cost.identical_phash_distance` | `integer` | `2` |
| `vision_cost.reuse_recent_descriptions` | `integer` | `4` |
| `vision_cost.screenshot_scale` | `number` | `1` |
| `vision_cost.skip_identical` | `boolean` | `true` |
| `vision_cost.skip_on_route_prediction` | `boolean` | `true` |
| `vision_cost.symptom_decision_on_full` | `boolean` | `true` |
| `vision_endpoints[].api_key_ref` | `string` | required |
| `vision_endpoints[].base_url` | `string (uri)` | required |
| `vision_endpoints[].fallback_endpoint_id` | `string \| null` | `null` |
| `vision_endpoints[].family` | `string` | required |
| `vision_endpoints[].id` | `string` | required |
| `vision_endpoints[].keep_warm` | `boolean` | `true` |
| `vision_endpoints[].max_concurrent_agents` | `integer` | `2` |
| `vision_endpoints[].max_context_tokens` | `integer` | `32768` |
| `vision_endpoints[].max_image.height` | `integer` | `1080` |
| `vision_endpoints[].max_image.width` | `integer` | `1920` |
| `vision_endpoints[].min_balance_usd` | `number` | `1` |
| `vision_endpoints[].model` | `string` | required |
| `vision_endpoints[].name` | `string` | required |
| `vision_endpoints[].request_timeout_ms` | `integer` | `180000` |
| `vision_endpoints[].thinking` | `"disabled" \| "unknown"` | `"disabled"` |

<!-- generated:settings:end -->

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

Every GitHub call for a project (issue filer, test issue, status route, Health check) goes through `client(target)` or `request(target, …)`. The token is resolved right before each request leaves control. After a `401` on an installation token, control mints a new one and sends the request once more.

### Routes

Under `/api/github`, not `/api/v1`. The two redirects from github.com (`callback`, `setup`) are not in `API_ROUTES`; the other four are. All need an admin session or an API token.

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
| `GET` | `/api/v1/metrics` | One JSON snapshot for monitoring: queue by wait reason, jobs active and ended in the last hour and day, every health check's status, database and blob sizes, agents and hosts by status |
| `GET` | `/api/v1/settings/secrets` | List: name, kind, hint, age, expiry, `used_by` |
| `PUT` | `/api/v1/settings/secrets/{name}` | Set or replace (`value`, `kind`, `description`, `label`, `expires_at`) |
| `DELETE` | `/api/v1/settings/secrets/{name}` | Delete; `409` while config uses it, unless `?force=true` |
| `GET/PUT/DELETE` | `/api/v1/projects/{project_id}/credentials[/{name}]` | Project test credentials (`{{cred:name}}`) |

To poll control from a monitoring system without shell access, read `/api/v1/metrics` with an API token:

```bash
curl -s -H "Authorization: Bearer <API_TOKEN>" https://<CONTROL_HOST>/api/v1/metrics | jq '.queue, .health.summary'
```

The full route table is in [api.md](api.md), generated from `API_ROUTES` in `packages/shared/src/api.ts` (also published as `packages/shared/openapi.json`).
