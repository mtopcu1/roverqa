---
reviewed: 2026-12-02
---

# Troubleshooting

The most common problems in one place, by symptom. Each guide has its own table for its topic; this page links there. For anyone whose Rover isn't doing what they expect.

Deeper: [reference/settings.md](reference/settings.md#system-health) (what each health check tests), [reference/infra-errors.md](reference/infra-errors.md) (when a model service refuses).

Problems with your app depend on where it runs: see [Your app](#your-app), grouped by **App at a URL**, **App next to Rover** and **App inside the agent** ([app modes](app-modes.md)).

## Start here

```mermaid
flowchart TD
  A["Something is wrong"] --> H["Open Settings → Health"]
  H -- "a row is red or orange" --> F["Copy that row's fix"]
  H -- "all green" --> L["Read the logs:<br/>docker compose -f deploy/docker-compose.yml logs bootstrap agent"]
```

Every health row has a copyable fix. Most problems show up there first.

### Follow one run in the logs

Control logs each run and job as it changes: `run started`, `job failed`, `job requeued`, `run ended`, plus `agent connected`, `agent disconnected`, `agent offline (missed heartbeats)` and `agent rejected job`. Each line has the ids, so one search finds a run's whole story.

Run this in a shell on the compose machine:

```bash
docker compose -f deploy/docker-compose.yml logs control | grep <RUN_ID>
```

`<RUN_ID>` is the id in the run's page address (`run_…`). Use a job id (`job_…`) or agent id (`agt_…`) the same way.

### Match a dashboard error to the log

A server error in the dashboard ends with `(ref <REQUEST_ID>)`. Search control's log for that id: the `unhandled error` line has the cause, and the `request failed` line has the route, status and caller. Refused requests (`401`, `403`), such as a wrong password or a bad API token, also log `request failed`, without the password or token. The `client` field is the address that connected: behind a reverse proxy, that is the proxy.

```bash
docker compose -f deploy/docker-compose.yml logs control | grep <REQUEST_ID>
```

`<REQUEST_ID>` is the text after `ref` in the message. A reverse proxy that sets `x-request-id` keeps its own id.

### What an agent sends to control's log

An agent's own output is gone once its container is removed, so the lines that explain a failure also go to control, tagged with the job id. They read `agent: tool … failed`, `agent: claude: …` (the brain's error output) and `agent: warning: …`. At most 20 a minute per job.

```bash
docker compose -f deploy/docker-compose.yml logs control | grep '"agent: '
```

On a host, the supervisor also reads the last 40 lines an agent container printed before it removes the container. When the job fails, its outcome ends with `last output: <MESSAGE>`: the agent's last error or warning (only its message), or its last line when it printed none. Control keeps the lines on the job as `output_tail` (at most 4 KB) and logs them as `agent container output` with the host and job ids. Stored credential values are replaced everywhere. To read them without access to control's log:

```bash
curl -s '<CONTROL_URL>/api/v1/jobs/<JOB_ID>' -H 'authorization: Bearer <API_TOKEN>' | jq -r .output_tail
```

## Starting the stack

| Symptom | Fix |
|---|---|
| `required variable ROVERQA_ADMIN_PASSWORD is missing` | Create `deploy/.env` from `deploy/.env.example` ([quickstart](quickstart.md) step 3). |
| `required variable ROVER_VISION_BASE_URL is missing a value` (or `ROVER_VISION_MODEL`) | Fill in `ROVER_VISION_BASE_URL` and `ROVER_VISION_MODEL` in `deploy/.env`. |
| `port is already allocated` | Set `ROVERQA_PORT=<FREE_PORT>` or `TASKBOARD_PORT=<FREE_PORT>` in `deploy/.env`. |
| Windows: `/usr/bin/env: 'node\r': No such file or directory` or `exec /usr/local/bin/roverqa-agent-entrypoint: no such file or directory` | The clone has Windows line endings. Fix: [troubleshooting on macOS and Windows](quickstart.md#troubleshooting-on-macos-and-windows). |
| macOS or Windows: containers stop with exit code `137` | Docker Desktop's memory limit is too low: [set up Docker](quickstart.md#set-up-docker-first). |
| Agent restarts with `no ROVERQA_AGENT_TOKEN and no token file` | `bootstrap` didn't finish: `docker compose -f deploy/docker-compose.yml logs bootstrap`. |
| Agent exits with `run: agent config (<FILE>): <FIELD>: <PROBLEM>` | The `--config` file is missing, isn't valid JSON, or has a wrong value. Fix the field it names. Without `--config`, the same message names the `ROVERQA_*` variables instead. |
| `data dir <DIR> is in use by another control process` | Another control already runs on that data dir (a second `docker compose` project, or a service plus a manual start). Stop the other one: `docker ps --filter name=control`. |
| Control exits with `port <PORT> on <HOST> is already in use (EADDRINUSE)` | Another process listens on that port. Stop it, or set `ROVERQA_PORT=<FREE_PORT>` (or `--port`) for control. |
| Control exits with `<VARIABLE> must be …` or `invalid config: <KEY> (<VARIABLE>): <PROBLEM>` | A variable, flag or config file key has a wrong value. Fix the one the line names, then start control again. |
| Control exits with `Unknown option '<FLAG>'` and the usage | Use one of the flags the usage line lists ([commands](reference/commands.md#cli-commands)). |
| `No secret-store key: control won't start without one.` | Set `ROVERQA_ENCRYPTION_KEY` ([settings.md](settings.md#before-you-start)). |
| Dashboard actions fail with `cross-site request refused` behind a reverse proxy | The proxy rewrites the `Host` header. Set `ROVERQA_PUBLIC_URL` to the address you open in the browser, or pass `Host` through. |
| First sign-in fails with `first start: set the admin password from localhost` | Set `ROVERQA_ADMIN_PASSWORD`, or open the dashboard on `localhost` or `ROVERQA_PUBLIC_URL` for the first sign-in. |
| `403` with `creating a token needs a dashboard session, not an API token` (or `revoking a token`, `signing every session out`) | These need a session from the admin password, not an API token. Sign in first, as in [get an API token](settings.md#get-an-api-token). |
| `413` with `request body too large` | Control caps request bodies: 64 KB without credentials (sign-in, host join), 1 MB for other API calls, 64 MB for an agent's screenshot upload. A bigger body is a bug or an attack. Behind a proxy, check it doesn't merge requests. |
| Control exits with `migration <FILE> failed on <DB>: …` | The upgrade's migration failed; the database was not changed. Go back to the previous control image, or restore the data dir from a backup, and report the line. |
| Control exits with `migration <FILE> failed on <DB>: it sorts before <APPLIED>, which this database already applied` | The image has a migration numbered below one the database already ran, so it would run out of order. Nothing was changed. Go back to the previous control image and report the line; the migration needs a higher number. |
| Control exits with `the disk holding … is full` | Free space on the data volume, or move the data dir to a bigger disk. |
| Health: Control `fail` with `<TASK> failing since …` | A periodic task (queue tick, heartbeats, findings sweep) keeps failing; control stays up and retries. `SQLITE_FULL`: free disk space. Otherwise: `docker compose -f deploy/docker-compose.yml logs control \| grep "periodic task failed"`. |
| Too few or too many lines in `docker compose -f deploy/docker-compose.yml logs control` (or `agent`) or `docker logs roverqa-host` | Set `ROVERQA_LOG_LEVEL` (`debug`, `info`, `warn`, `error`; default `info`) on that container and restart it. Each line is JSON with `component`; health rows log `health check changed` when their status changes (`previous` is `unknown` on the first run), and a `warn` or `fail` row again when its detail changes (with `previous_detail`). The agent's startup errors are JSON lines too. |
| Health: Control `fail` with `uploads refused: blob storage is full`, `disk almost full` or `disk is full`; agent logs the same; screenshots missing | Free disk space on control's data volume, or raise `ROVERQA_BLOB_QUOTA_GB` in `deploy/.env` and run `docker compose -f deploy/docker-compose.yml up -d`. The agent retries the upload; screenshots still waiting when its job container ends are lost. Control logs one `request failed` line with status `507` a minute, with `repeats`. The row warns from 90 % of the quota. |
| Agent logs `control refused blob <SHA> (HTTP <CODE>)`, one screenshot missing | Control will never accept that file (too large, malformed or of a type it doesn't store). The agent moves it to `blobs-rejected/` in its buffer volume and uploads the rest. Inspect or delete it there. |
| Agent logs `blob upload: <N> waiting (upload of blob <SHA> timed out after 60 s)` | Control or the network to it is slow. Each upload gives up after 60 s, and the agent goes on with the next screenshot. It tries the rest again every 30 s. Screenshots still waiting when the agent stops are uploaded after its next start. |

## No steps in the Live feed

| Symptom | Fix |
|---|---|
| An agent isn't on the Live feed, or the page says `<AGENT> isn't live any more` | The feed lists only live agents (online, busy or paused). An offline or finished agent's sessions play in the player on **Runs**: follow the link in the notice. |
| `bootstrap` logs `not starting a run: the brain has no Claude token yet` | Add `CLAUDE_CODE_OAUTH_TOKEN` in **Settings → Secrets**, then press **Launch** in the sidebar. |
| A job fails with `Claude CLI not found on this agent`, no steps; **Settings → Health → Agents** fails with the same reason | The agent image has no `claude`: Rover's agent image does not include it. [Add the Claude CLI to the agent image](quickstart.md#add-the-claude-cli-to-the-agent-image), then rebuild the stack's agent image or the host's. |
| `Claude token missing or invalid` or `claude exited with code 1`, no steps | The Claude token is missing or expired. `claude setup-token`, then replace the secret ([settings.md](settings.md#steps)). |
| A job is `blocked`: `brain budget: …` (a usage limit until a reset), or `brain rate limit: …` | The Claude plan's limit was hit mid-job. The job stopped early and is not a full run. A usage limit also holds the run's queue (below); it resumes by itself after the reset. Health → Claude token shows `warn` until the reset (15 min for an overload). To stop new jobs earlier, lower the caps in **Settings → Limits & usage caps**. |
| Jobs stay `queued`, agents idle | A usage cap is active, or no agent is connected. Check **Settings → Limits & usage caps** and **Settings → Agents & hosts**. |
| A job fails with `job setup failed: <REASON>` or `agent error: <REASON>` | The agent couldn't prepare or run the job, often a full disk or a temp dir it can't write in its container. Free space on the agent's volumes, then start the run again. The agent takes the next job meanwhile. |
| A job fails with `agent error: agent disk full: could not write <PATH> (ENOSPC)` | The agent's buffer volume is full. Free space on it (or give the agent container a bigger volume), then start the run again. The job's failed status was written from a small reserve the agent keeps for this. |
| Agent log: `outbox: <DIR>/state.json was unreadable; moved to … and rebuilt` | The agent's outbox state was cut off by a crash or a power cut. Nothing to do: the agent rebuilt it from its frame log and resends what control doesn't have. The moved-aside file can be deleted. |
| A job fails with `claude sent nothing for 600 s; the part was stopped` | The Claude CLI hung: no output for 10 minutes. The agent stopped it and resumed the session; after three such parts in a row, the job fails. Check the agent's network to Anthropic, then start the run again. |
| A job fails with `the brain stopped after <N> steps: claude failed 3 times in a row (claude said: "<REASON>")` | The job made progress, then the Claude CLI failed three parts in a row. `<REASON>` is its last error. Fix what it names (often the agent's network to Anthropic), then start the run again: the map keeps what the first steps found. |
| Live feed says "No steps yet" | No run is going. Press **Launch** in the sidebar (or `L`). |
| **Live updates paused: reconnecting to control…** at the top | The live feed lost control (restart, network drop, laptop sleep, a proxy error). The dashboard reconnects by itself, waiting up to 30 s between tries, then reloads what it shows. If it stays, check that control is running: `docker compose -f deploy/docker-compose.yml ps control`. When the session has expired, the sign-in form comes back instead. |
| Health → Agents: "job `<JOB_ID>` on `<AGENT>`: no step for N min" | The agent is connected, but the job made no step for over 10 minutes (a hung brain or browser). Open Live to see the last step. Then press **Stop agent** on Live feed (or **Stop run** on Overview), and read the agent log: `docker logs --tail 100 <AGENT_CONTAINER>`. |
| The first step says "Unknown screen" | Control was still downloading the embedder (~470 MB, log line `embedder ready`). It's cached afterwards. |
| Agent logs `control rejected this agent: bad_token: agent <ID>: resume token does not match` | Two agents use the same buffer volume, or one was copied. Give each agent its own buffer volume, or remove this agent's buffer volume and restart it: it registers as a new agent. |
| An agent container exits with code 2; its log says `control rejected this agent (close <CODE>): <REASON>; exiting` | Control closed the agent's socket with a code reconnecting can't fix: `4001` bad token, `4002` unsupported version, `4005` token revoked. Give the agent a valid token (or update its image for `4002`), then start it again. |

## Vision model

| Symptom | Fix |
|---|---|
| `fetch failed (getaddrinfo ENOTFOUND <GPU_HOST>)` | The containers can't resolve that name. Use the IP ([vision-model-setup.md](vision-model-setup.md#troubleshooting)). |
| `fetch failed (connect ECONNREFUSED <HOST>:<PORT>)` | Nothing listens there. Check that the vision server runs and that the endpoint's base URL has its port. |
| `401` from the vision endpoint | The key isn't in **Settings → Secrets**, or the endpoint doesn't point at it. |
| `402 … requires more credits` | Top up the hosted account. |
| `429 … rate-limited upstream` | The provider is busy; Rover retries. |
| Job fails: `vision endpoint <NAME> failing: …` | Vision failed 5 times in a row, so the job stopped early. Check the `Vision · <NAME>` row in **Settings → Health**, or set a fallback endpoint ([vision-model-setup.md](vision-model-setup.md#troubleshooting)), then start a new run. Suspects reported during the outage are under `rejected_at_gate`: **Re-run repro** verifies them. |
| A job is `blocked`: `vision budget (402): …` or `vision auth (401): …` | The provider refused the call: no credits left, or a wrong key. This is not a finding about your app. The run's queue is held: see the next row. |
| The run says **Queue held**; Health → Queue fails with `<N> held` | A budget or auth refusal stopped new jobs of the run. Top up the account or fix the key in **Settings → Secrets**, then press **Resume** on the run. A budget hold also resumes by itself once a balance check passes (every 5 minutes). **Stop** ends the run instead ([circuit breaker](reference/infra-errors.md#circuit-breaker)). |
| Launch refused: `budget preflight failed: <ENDPOINT>: …` | The vision endpoint's account has no credits left, or its key is refused. Top up or fix the key, then press **Launch** again. |
| The Launch sheet warns `<ENDPOINT>: balance … below the minimum …` | The run can start, but may stop when the credits run out. Top up, or lower the endpoint's **Minimum balance** in **Settings → Vision models**. |
| Health: thinking output, or context too small | Serve an instruct model with a context of at least 24 576 tokens (32 768 recommended). |

## Your app

Same for all three modes:

| Symptom | Fix |
|---|---|
| Agents still test TaskBoard | Pass your override file (`-f deploy/my-app.yml`) on every compose command ([add-your-app.md](add-your-app.md#troubleshooting)). |
| Job fails: `app reset failed (…); the session did not start` | The app's reset URL or command failed or didn't answer in 2 minutes, so Rover didn't test on a dirty app. Press **Test** on the instance under **Settings → Target app → App instances** ([fresh start](app-modes.md#fresh-start)). |
| Jobs stay queued while agents are idle | Every app instance is in use: one job per instance at a time. Add instances ([how](add-your-app.md#give-rover-several-app-instances)); with one app URL, jobs run one at a time. |
| Job `blocked`: `app network: …` or `app timeout: …` | The agent couldn't reach the app (or its reset URL) at job start, so the job didn't test a dead app. **Settings → Health → Target app** shows whether the hosts reach it. Start the app or fix its URL, then start the run again. |
| Job fails: `cannot assign: …` and the run ends `failed` | The job couldn't be handed to an agent: its persona was removed, or the vision endpoint isn't configured. Fix the setting named in the message, then start the run again. |
| Job fails: `agent did not stop within … s` | The agent was asked to stop and never confirmed. The job ends after the stop grace (**Settings → Limits & usage caps → Timeouts → Graceful stop**) plus 2 minutes, and its slot is freed. Check the agent's logs for a hung browser or brain. |
| Job waits with `rejected by N agents: …`, or fails with `rejected by every agent (3): …` | Agents refuse the job, and the message says why. A job that 3 different agents refuse fails. Fix what the reason names (for example the agent version, or a missing plan), then start it again. |
| Job fails: `agent lost: offline for more than 10 min` (`; app instance … is freed for other jobs`) | The agent went away mid-job and didn't reconnect within 10 minutes (after a control restart, 10 minutes from the restart). The run can end, and its app instance (if it had one) is free again for other jobs; check the agent's logs. |
| A job goes back to the queue: `lost its agent N time(s): host <NAME> offline for more than 3 min` | Its host went offline mid-job. The job starts again on another host. Check that host with `docker logs roverqa-host`. |
| Job fails: `lost its agent 3 times: …` | The job's agent was lost 3 times: its host went offline, its container did not start or never appeared, or the agent restarted without it. The reason after the colon is the last loss. Fix that host or agent (`docker logs roverqa-host`), then start the run again. These losses do not count as rejections. |
| Agent log: `control error on <METHOD>: …`, and steps show screen method `control_error` | Control answered a memory call (identify, recall, route, steering) with an error. The agent keeps going without that answer, and an unidentified screen is matched when its step arrives. Control logs the same refusal as `rpc refused` (or `rpc failed`) with `method`, `code`, `agent_id` and `job_id`: `docker compose -f deploy/docker-compose.yml logs control \| grep '"rpc '`. It is a bug to report, not a network problem. |
| Every repro attempt is `inconclusive` ("replay broke at step N") | The reset URL doesn't put the app back to its seed. Call it from inside an agent container and check. |
| Agent types `{{cred:email}}` literally | The credential doesn't exist in this project: `GET /api/v1/projects/<PROJECT_ID>/credentials`. |

### App at a URL

| Symptom | Fix |
|---|---|
| Agent can't reach the app: `fetch failed` | Inside a container, `localhost` is the container. Use `host.docker.internal` (compose) or a LAN name, make the app listen on `0.0.0.0`, and open its port. |
| Health: target `not reachable from <HOST_NAME> (…)` | That host can't reach the app from where its agents run. Make the app listen on `0.0.0.0`, check the URL, and run `curl -i <APP_URL>` on that host ([app health](reference/hosts.md#app-health)). |
| Health: target `unknown`, `no host checked it yet` | Fine: no host has checked the app yet, and control can't reach it itself. A host checks it within a minute of connecting. |
| Repros fail with connection errors, or differ while other agents run | Agents share one app: parallel repro jobs reset it under each other. Run one agent at a time, or use **App inside the agent**. |

### App next to Rover

| Symptom | Fix |
|---|---|
| `ENOTFOUND myapp` | The service isn't in the stack: pass both `-f` files and check `docker compose … ps`. |
| Host agents can't reach the app | Only agents on the compose machine reach the stack. Run the supervisor on `roverqa_default` ([agent-hosts.md](agent-hosts.md#app-next-to-rover)) or use **App at a URL**. |
| Repros fail with connection errors, or differ while other agents run | Agents share one app: parallel repro jobs reset it under each other. Run one agent at a time, or use **App inside the agent**. |

### App inside the agent

| Symptom | Fix |
|---|---|
| Host **degraded**: "no agent image is set" | [Set the agent image](agent-hosts.md#set-the-agent-image). |
| Jobs fail with "never connected" | The app in the image didn't start, so the agent didn't either: `docker run --rm -e ROVERQA_AGENT_TOKEN=doctor-only -e ROVERQA_DOCTOR_PER_JOB=1 <AGENT_IMAGE> doctor` on the host. The placeholder token keeps it from waiting for a stack's token file. |
| Health: target `warn` | Expected: control can't reach an app inside the agent. |
| Log: `roverqa-app: WARNING: started as uid …, not root` | The app image has a `USER` line, so the app can read the agent's tokens. Remove it ([app modes](app-modes.md#how-the-app-and-the-agent-are-kept-apart)). |

## Exploring and findings

| Symptom | Fix |
|---|---|
| Many `act_failed` (missed clicks) | Check the `Vision · <NAME>` row in **Settings → Health**: it runs a locate probe. If it warns, use a larger vision model ([reference/exploration.md](reference/exploration.md#troubleshooting)). |
| Findings stay `rejected_at_gate` | The click didn't land or the symptom wasn't visible. **Re-run repro** overrides ([findings.md](findings.md#troubleshooting)). |
| Many `flaky` / `not_reproduced` | The app doesn't start from the same state: reset URL, frozen clock, data seed ([add-your-app.md](add-your-app.md#set-up-the-project)). |
| Issues aren't filed | GitHub token secret, repo and permissions ([findings.md](findings.md#troubleshooting)). |
| Repro job fails: `stopped, but the repro did not stop within N s` | The repro was stopped (deadline or a manual stop) while a browser or brain call hung. The finding is retried later. The agent shows `stopping` and takes no job until the hung call returns; after 2 minutes it restarts. If it keeps happening, check the app for a dialog that blocks the page, and the vision endpoint's response times. |
| Job failed with `frame <TYPE> rejected: <REASON>` | Control couldn't store one of the agent's messages five times in a row, over at least a minute. It set the message aside and failed the job, so the agent isn't blocked. The reason names the cause (often the embedder). Fix it, then launch again. The message is kept in control's `dead_frames` table. |
| By-design behaviour keeps coming back | Label the issue `rover:intended`, or add a known limit. |

## Agent hosts

| Symptom | Fix |
|---|---|
| Join token rejected or expired | Tokens work once, for 60 minutes ([agent-hosts.md](agent-hosts.md#troubleshooting)). |
| Jobs fail with "never connected" | Agent containers can't reach control: `ROVERQA_AGENT_NETWORK` or `ROVERQA_AGENT_CONTROL_URL`. |
| Host **degraded** | Docker socket not mounted, or the agent image isn't set or isn't on the host ([set it](agent-hosts.md#set-the-agent-image)). |
| Host **degraded**: `agent: Claude CLI installed: claude not found` | The host's agent image has no `claude`. Build one with it ([how](quickstart.md#add-the-claude-cli-to-the-agent-image)) and set it as the host's agent image. |

## Dashboard

| Symptom | Fix |
|---|---|
| The window says **Connecting to control…**, then **Control is not answering** | The browser reaches the dashboard but not control's API, or control hangs. Check `docker compose -f deploy/docker-compose.yml ps` and control's log, then press **Retry**. Behind a reverse proxy, check that it forwards `/api`. |
| A page says **Couldn't load …** with the reason and **Retry** | Control answered with an error or didn't answer. Press **Retry**; if it fails again, read control's log: `docker compose -f deploy/docker-compose.yml logs control`. The page never shows "no data" for a failed request. |
| The window says **Cannot reach control.** with **Retry** | The browser got no answer from control: control is down, restarting, or the network or a proxy in front of it fails. Check `docker compose -f deploy/docker-compose.yml ps control` and its log, then press **Retry**. |
| The window says **Control answered with an error.** with a `ref` and **Retry** | Control is up but failed the first request. Press **Retry**; if it repeats, find the ref in control's log: `docker compose -f deploy/docker-compose.yml logs control \| grep <REF>`. |
| The login form comes back while you work, on any page, with **Your session ended** | It expired, you signed out in another tab, or control restarted with a new secret key. Sign in again: the page and anything you typed stay as they were. If it also says **Your last change was not saved**, press **Save** (or the button you used) again. |
| A red note under a button, e.g. `internal error (ref 01J…)` | That action failed; nothing changed. The note gives control's reason. Fix it, then press the button again. For an `internal error`, look up the ref in control's log. |
| `Control did not answer (HTTP 502 from a proxy)` | A reverse proxy answered because control is down or restarting. Check `docker compose -f deploy/docker-compose.yml ps` and control's log, then retry. |
| `Got a web page instead of control's answer` | A proxy or login page in front of control answered. Open the dashboard on control's address, or let the proxy forward `/api`. Reload, then check that your last change was saved. |
| `Control's answer didn't match this dashboard version: reload the page.` | The page is older than control (control was updated). Reload the page. |
| **Settings** marks a field red and **Not saved. Check the marked fields** | Control refused that value. Change the marked field as its note says, then press **Save** again. |
| Deleting a secret says **Still used by …** and offers **Delete anyway** | Config still refers to the secret. Pick another secret in those settings first, or press **Delete anyway**: they then fail until you pick another one. |
| **Something went wrong** with an error message instead of a page | The page hit a bug while drawing. Press **Back to Overview** or **Reload**, and report the message shown. |
| A button you expect is missing (**Stop run**, **Export**, **Run doctor**, …) | It shows only when it can work: a run is going, the map has screens, the host is connected. With no project, the sidebar shows **Create a project** instead of **Launch**. |

## Start over

```bash
docker compose -f deploy/docker-compose.yml down -v
```

This removes all volumes: map, steps, findings, secrets and the agent token. Then follow the [quickstart](quickstart.md) from step 6: the Claude token secret is gone too, so hand it to bootstrap again.
