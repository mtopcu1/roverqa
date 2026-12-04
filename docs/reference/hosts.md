# Agent hosts: supervisor reference

Reference for contributors, coding agents and admins scripting hosts. The user guide is [docs/agent-hosts.md](../agent-hosts.md). Code: `packages/host/` (supervisor), `packages/control/src/hosts/`, protocol in `packages/shared/src/host-protocol.ts`.

## Enrollment and connection

```mermaid
sequenceDiagram
  participant D as Dashboard
  participant C as Control
  participant S as roverqa-host
  participant A as agent container
  D->>C: Add host (name, max agents, image)
  C-->>D: docker run command with join token rqj_… (once, 60 min)
  S->>C: POST /api/v1/host/join (join token)
  C-->>S: host credential rqh_… (stored hashed in control)
  S->>C: WebSocket /api/v1/host/ws, host.hello
  C-->>S: host.welcome, host.config
  C->>S: agents.start (job, per-job agent token, env)
  S->>A: docker create + start (labels, shm, network)
  A->>C: own WebSocket /api/v1/agent/ws (agent token)
  C->>A: job.assign (job, secrets in memory)
```

- The supervisor dials out and never listens. It keeps the host credential in `ROVERQA_STATE_DIR` (mode 0600), written atomically. A credential file it can't read is renamed to `credential.json.unreadable-<ms>` and treated as missing: the supervisor joins again if it has a join token. The compose bootstrap re-adds the host only when that file is missing and the host is not online.
- The host socket is not durable: every `host.status` carries the full container list, and control reconciles: a container that exited or vanished fails its job; a slot whose container never appeared within 3 min, or failed to start, sends its job back to the queue as an executor loss (the job fails after 3 losses: `lost its agent 3 times: …`); containers control doesn't know are stopped. A host offline more than 3 min (`HOST_LOST_MS`) sends its jobs back to the queue the same way.
- The credential remembers which control it is for. URLs are compared in one spelling (scheme and host lower case, default port and trailing slash dropped). A credential for another control, with no join token, stops the supervisor with `the stored credential is for <OLD>, but ROVERQA_CONTROL_URL is <NEW>`. A join URL that doesn't answer like control (a path, a proxy page, the wrong port) fails with `join failed: … did not answer like Rover control (HTTP <STATUS>, <CONTENT_TYPE>)`.
- A Docker daemon that accepts requests but doesn't answer within 5 s (a hung daemon) counts as unreachable: the status and the hello still go out, so the host stays online and shows the error. The supervisor logs `Docker is not reachable` once, with the socket and a fix, and `Docker is reachable again` when it is back.
- If the credential can't be written right after the join (a full disk), the supervisor keeps it in memory, logs `could not save the host credential to …`, and saves it again with every heartbeat until there is room.
- While a host reports Docker unreachable (a daemon restart or upgrade), control doesn't reconcile: the host shows the error and its jobs keep running. If Docker is still unreachable after 6 min (`DOCKER_DOWN_GRACE_MS`), the host's jobs fail with "Docker on this host has been unreachable for N min".
- Both ends watch the socket. The supervisor keeps the heartbeat interval control sends within 1 s to 5 min, and a stop grace within 10 min (decision H14). Control drops a supervisor after 3 heartbeat intervals without a frame. The supervisor pings control with every heartbeat and reconnects after 3 intervals without a pong or frame, so a half-open connection lasts under a minute. A reconnect never waits for work still running: an image pull, a container stop or a doctor run goes on and sends its result on the next connection. Doctor and update pulls run beside the other frames, so a config change never waits behind them.
- On SIGTERM or SIGINT (`docker stop`, Ctrl-C) the supervisor closes its socket with a normal close and exits 0 at once. Agent containers keep running; the next supervisor takes them over after its welcome.
- Job data and secrets never pass through the supervisor. Agents connect to control themselves with a per-job agent token.

## Messages

| Direction | Message | Meaning |
|---|---|---|
| supervisor → control | `host.hello` | Identity, version, Docker info, containers |
| supervisor → control | `host.status` | Resources, Docker state, full container list. Slots and draining are control's; the supervisor doesn't enforce them |
| supervisor → control | `agents.started`, `agent.exited` | Container lifecycle per job |
| supervisor → control | `apps.health` | What the supervisor's [app checks](#app-health) found: one result per app, with `request_id` when it answers an `apps.check` |
| supervisor → control | `doctor.result`, `update.result`, `log` | Answers. Every supervisor warning and error also goes to control's log as `log` (`host: <message>`, with the host id) |
| control → supervisor | `host.welcome` / `host.reject` | Handshake (`bad_token`, `version_unsupported`, `revoked`, `protocol_error`) |
| control → supervisor | `host.config` | Max agents, agent image, draining |
| control → supervisor | `agents.start`, `agents.stop` | Start one container per job; stop with a grace period |
| control → supervisor | `apps.watch`, `apps.check` | The apps to check on an interval (the whole list, sent when it changes); check these now |
| control → supervisor | `doctor.run`, `host.update` | Run the doctor; pull images and replace the supervisor (best effort) |

A self-update ends with the supervisor's next `host.hello` (`control/src/hosts/self-update.ts`). A hello on a new version is `done`. A hello still on the old version after a version was asked for is `failed` (`update to <V> rolled back: still <OLD>`); a tag that is no version, such as `latest`, can't be checked and stays `done`. No hello within 10 min of `restarting` is `failed` too.

## Host status

```mermaid
stateDiagram-v2
  [*] --> pending: Add host
  pending --> online: joined, checks pass
  online --> degraded: Docker or image problem
  degraded --> online: fixed
  online --> offline: socket lost
  offline --> online: reconnected
  online --> revoked: Revoke & remove
  degraded --> revoked
  offline --> revoked
  revoked --> [*]
```

## Agent containers

| Setting | Value |
|---|---|
| Command | `run --once` (one job, then the container exits and is removed) |
| Exit | Watched with `docker wait`: `agent.exited` goes out as soon as the container ends, so the slot frees at once. The heartbeat catches anything missed. Each exit is sent once per container id, with the last 40 lines the container printed (at most 4,000 characters), and the container is removed only once control answered a ping sent after the frame (at most one heartbeat later). An exit not confirmed when the socket closes is sent again after the reconnect. A container Docker can't remove is retried with every status and never stops the heartbeat |
| Init | `Init: true` (tini as PID 1 reaps Chromium's and the app's child processes) |
| Env | `ROVERQA_CONTROL_URL` (the supervisor's URL, or `ROVERQA_AGENT_CONTROL_URL`), `ROVERQA_AGENT_TOKEN` (per job), `ROVERQA_AGENT_NAME`, `ROVERQA_APP_URL` (the project's ready URL) |
| `/dev/shm` | `ROVERQA_AGENT_SHM_MB`, default 1024 MB |
| Network | `ROVERQA_AGENT_NETWORK`, default Docker's bridge |
| Start timeout | 3 min (`START_TIMEOUT_MS`): a container that never appears sends its job back to the queue (an executor loss). A container that runs but whose agent never says hello fails its job (`control rejected the agent: …` or `… never connected to control: …`) and is stopped |
| Start deadline | 2.5 min on the host (`START_DEADLINE_MS`): a start still waiting for its image pull is reported as failed and its container is never created; its job goes back to the queue (an executor loss). The pull goes on, so the next start uses the image |
| Order | Starts and stops are ordered per job. Different jobs run side by side: a slow pull or stop of one job doesn't hold another. A stop for a job that is already stopping joins it |
| Stop | `docker stop` with the grace control sends. If it fails or hasn't returned after grace + 30 s, the supervisor runs `docker kill` |
| Agent record | Control registers one agent per job container (`<host>-<n>`, its own token). Once the container is gone, control revokes the token and sets the agent's `finished_at`: it never comes back. The overview keeps finished agents behind **+N offline** for history, and leaves them out of its **Agents running** total. The **Live feed** lists only live agents. A finished agent's sessions are on **Runs** |

Labels on the containers the supervisor creates:

| Label | Value |
|---|---|
| `io.roverqa.kind` | `agent`, `doctor` or `app-probe` (a short-lived [app check](#app-health)) |
| `io.roverqa.host-id` | the host's id (`hst_...`) |
| `io.roverqa.job-id` | the job's id (agent containers started for a job) |
| `io.roverqa.warm` | the key of the project a warm container waits for (no job label) |

On every connect, the supervisor removes agent, doctor and app-probe containers with its host id whose job control no longer expects. It keeps the warm containers it booted itself; after a supervisor restart, the old ones are removed and new ones boot.

## Warm containers

User view: [app modes](../app-modes.md#warm-containers). Code: `packages/host/src/warm.ts`.

```mermaid
sequenceDiagram
  participant C as control
  participant S as supervisor
  participant W as warm container
  S->>W: create + start (Cmd warm, no token)
  Note over W: app boots, ready check, agent waits for its launch file
  W->>W: write ROVERQA_WARM_READY_FILE
  S->>W: readiness check every 250 ms (HEAD archive)
  C->>S: agents.start (job, agent token, env)
  S->>W: PUT archive: /run/roverqa-launch/launch.json (0600, uid 1000)
  S->>W: rename to roverqa-agent-<job id>
  S->>C: agents.started (container id)
  W->>C: agent hello with the job's token
  S->>S: refill in the background (when a slot is free)
```

| Setting | Value |
|---|---|
| Count | `ROVERQA_WARM_APPS` per project (default 1, 0 to 16; 0 = off) |
| Project | The agent image plus the env of the agents.start (`ROVERQA_APP_URL`): its key is a hash of both |
| Command | `warm`: the agent waits for `ROVERQA_LAUNCH_FILE`, reads it, deletes it and runs the job like `run --once` |
| Env | The project's env, `ROVERQA_CONTROL_URL`, `ROVERQA_LAUNCH_FILE`, `ROVERQA_WARM_READY_FILE`, and `ROVERQA_AGENT_TOKEN=warm-waiting-for-launch` (a placeholder, so the entrypoint doesn't wait for a token file) |
| Launch file | `{agent_token, agent_name, control_url, env}` in a directory only the agent's user (`node`, uid 1000) can read, never the app's user |
| Readiness | Ready once the agent wrote `ROVERQA_WARM_READY_FILE` (`/home/node/.roverqa-warm-ready`, where the app's user can't write). The agent starts only after the app answered its ready check, so the file means both are up. Agent images older than the file: the agent's `warm: waiting for a job` log line counts too. Checked every 250 ms; not ready within 180 s, or stopped: removed, a failure of its project |
| Claim | A ready warm container of the job's project. One that can't take the launch file is removed, and the next is tried |
| Booting | With no ready one but one booting, the job waits for it (no other job takes it), at most until 30 s before its start deadline (a fifth of the deadline when that is shorter). Not ready by then: the job starts cold and the container stays for the next job. With none booting, the job starts cold |
| Job id | Labels can't change after create: a claimed container's job comes from its name (`roverqa-agent-<job id>`) in status, exits, stops and the connect cleanup |
| Capacity | Running job containers + warm containers ≤ max agents (0 while draining). A refill counts its slot before its container is created. A job start removes the oldest warm container of the project used longest ago when it needs the slot; one still being created is removed before it starts. One pool change at a time, so a refill never takes a slot a start already counted |
| Refill | In the background after each start, each status and each finished create: the projects that miss most first, one create at a time per project. The create runs outside the pool lock, so a job start never waits for a boot |
| Failures | A warm container that ends or disappears before a job takes it counts as a failure of its project. After 3 in a row, the project gets no more warm containers until the supervisor restarts; a claim resets the count |
| In host.status | Listed in `containers` with `job_id: null`; control's reconcile ignores containers without a job |
| Stats | Each `agent container started` log line: `hit` (`ready`, `booting` or `cold`), `claim_ms` (from the start request to the container), `warm_hit_rate` and `booting_rate` (of all jobs since the supervisor started), `claim_p95_ms` (last 200 jobs). `WarmPool.stats()` has the same, with the pool's ready and booting counts |

Watch how jobs get their containers (bash):

```bash
docker logs roverqa-host 2>&1 | grep 'agent container started' | tail -n 20
```

`"hit":"ready"` is a warm hit. A high `booting_rate` means jobs come faster than warm containers boot: raise `ROVERQA_WARM_APPS`, or give the host more slots.

### Refill methods

The pool makes warm containers through a `RefillMethod` (`fill(spec, name, signal) → container id`). `signal` aborts when the slot went to a job while the container was being made. The default, **cold boot**, creates and starts the container: the app boots from scratch.

A **checkpoint/restore** method could implement the same interface: on Linux with Podman and CRIU, restore a container checkpointed right after its app was ready. It pays off only where a cold boot takes more than about twice as long as a restore. It is not built.

## App health

User view: **Settings → Health**, one **Target app** row per app. Code: `packages/host/src/app-health.ts`, `packages/control/src/health/app-health.ts`, `packages/control/src/health/instances.ts`, `packages/control/src/health/checks-target.ts`.

Control often can't reach the target app: it runs next to the agents, or inside the agent image. So the supervisors check it from where the agents run and report to control. Control never loads the app itself: while no host has reported, the row says so.

```mermaid
sequenceDiagram
  participant C as control
  participant S as supervisor
  participant A as the app
  C->>S: apps.watch (apps, interval)
  loop every interval, at job start, on apps.check
    S->>A: GET the app's URL, from the agent network
    S->>C: apps.health (status, reason, latency, checked_at)
  end
  Note over C: Health shows "checked by host X, N s ago"
```

A supervisor lists `app_health` in its `host.hello` features. Only those supervisors get `apps.watch`: right after the welcome, then whenever the list changes. One entry per app, across projects: two projects on the same scheme, host and port share it.

### Where a supervisor checks from

| Mode | Checked from (first that applies) | `via` |
|---|---|---|
| App at a URL, App next to Rover | The supervisor itself, when it shares the agent network (`ROVERQA_AGENT_NETWORK=self`) | `supervisor` |
| | A ready [warm container](#warm-containers) | `warm` |
| | A short-lived container of the agent image on the agent network (`io.roverqa.kind=app-probe`) | `probe` |
| App inside the agent | A ready warm container of the app's project | `warm` |
| | A running job container of the app | `job` |
| | Neither: nothing is reported. The agent's own check at job start covers it | |

The check loads the URL with no redirects followed (a redirect is an answer) and gives up after 5 s (`APP_HEALTH_TIMEOUT_MS`). Below 400 is `ok`; no answer, or 400 and up, is `error` with a short reason (`ECONNREFUSED`, `timed out`, `answered 502`). A check that couldn't run (Docker refused the exec, no agent image yet) reports nothing and logs a warning: a report always says something about the app, never about the host.

| When | `trigger` |
|---|---|
| Every 60 s (`APP_HEALTH_INTERVAL_MS`; control may send 10 s to 10 min) | `interval` |
| A job of the app starts on the host (`agents.start` carries the app) | `job_start` |
| **Test** or **Test all** on the Health page (`apps.check`; control waits up to 12 s for the answers) | `request` |

### How control reads the reports

| Reports | Row |
|---|---|
| Every host that checked reaches it | `ok`: `answered 200 · N hosts reach it`, latency as the metric |
| Some hosts reach it, others don't | `warn`: `X can't reach it (reason); Y can` |
| No host reaches it | `fail`: `not reachable from X (reason)` |
| An agent couldn't reach it at job start | `fail`, or `warn` when a host reached it before. Shows for 15 min, or until a host reaches the app again |
| No report in the last 3 intervals (`APP_HEALTH_STALE_INTERVALS`) | `unknown` with "no host checked it yet" (or "no host checks apps yet"). Never `warn` or `fail` |
| An instance of the app failed a health check | `fail`: `instance X failed its start screen check`, and under it what was found, who said so and when. See [Health per app instance](#health-per-app-instance) |

Each row says who checked it (`source`: host or agent, with the time) and which projects use the app (`used_by`).

### Health per app instance

Code: `packages/control/src/health/instances.ts`. Control keeps the last check of each kind per app instance in its database, so the health is still there after a restart.

| Check | Who reports it | Unhealthy when |
|---|---|---|
| `reachable` | Hosts (every report above), and the agent at job start | The app did not answer |
| `start_screen` | The agent's start check | The first frame is blank |
| `start_screen` | Control, from the engine's answer on an engine run | The stream starts on a screen the project does not know |

What control does with an unhealthy instance. The check is what decides: the agent's `app.health` that says unhealthy, or the engine's answer. What the agent writes on its `job.status` (a typed app error, its words) decides nothing here; a job that ends `blocked` with no failed check ends `blocked`, as said.

| Situation | What happens |
|---|---|
| A job's instance fails a check | The job goes back to the queue and starts again on a fresh instance. Its waiting reason names the instance and the check |
| A host does not reach the instance | The instance shows on the Health row and is taken last when a job needs one. A running job stays on it, and its own agent's check decides; the host's check is the health the checker hears with the job's next records, until a newer check |
| Records the job sent from that instance | Discarded: nothing of them becomes a lead, and a lead that already reached the inbox is closed with reason `app_unhealthy` |
| Two fresh instances in a row fail too (`FRESH_INSTANCES_TO_BLOCK`) | The job ends `blocked` with the check that failed. The other jobs of that run are not started again after a failed check |
| Two instances in a row start on the same screen the project does not know | The app changed, not the instance: the second instance is healthy and the job goes on |
| The job needs an instance | One no check failed on is taken first. An unhealthy one is taken only when no other is free (the agent resets it at the start) |

On **Settings → Health**, the row of the app lists each unhealthy instance under its detail: the instance, the check that failed with what was found, who said so and how long ago. The same list is `unhealthy` on the row in `GET /api/v1/health/checks`.

> [!NOTE]
> The start screen answer of the engine reaches control after the first records of a stream were sent, so the job is stopped first and started again when its agent has answered the stop.

### Agent at job start

Before the fresh start of a job's first session, the agent loads the app's URL (15 s timeout) and reports the result as an `app.health` check (`reachable`); once the browser is open it probes the first frame (`start_screen`). A verification job (a plan replay) makes the same two checks before its first step. No answer, a reset URL that doesn't answer, or a blank first frame ends the job `blocked` with an [infrastructure error](infra-errors.md) of service `app`; what follows for the instance comes from the check (above). Control adds it to the app's row. An app error never holds the run's queue.

### Troubleshooting

| Row says | Fix |
|---|---|
| `not reachable from <HOST> (ECONNREFUSED)` | The app is down, or listens only on `127.0.0.1`. On that host, run `curl -i <URL>` from a container on the agent network. |
| `not reachable from <HOST> (ENOTFOUND)` | The agent network doesn't resolve the app's host name. Put the app on the same Docker network, or use a name the agents can resolve. |
| `<HOST_A> can't reach it …; <HOST_B> can` | The hosts' networks differ. Fix the network of the failing host, or drain it. |
| `no host checks apps yet` | No connected supervisor knows `apps.watch`. Add a host, or update its supervisor. |
| `no host checked it yet` for App inside the agent | No warm or job container of the app runs yet. Set `ROVERQA_WARM_APPS` to 1 or more, or start a run. |
| `instance <ID> failed its start screen check` | Open the app as a new session sees it. A blank page means the app did not start; an unknown start screen means the app or its data changed. The row clears with the next healthy check of that instance. |
| `the last report, from <HOST>, is N min old` | That host stopped checking: it is offline, or its supervisor restarted. See **Settings → Agents & hosts**. |

`<HOST>`, `<HOST_A>` and `<HOST_B>` are host names from **Settings → Agents & hosts**; `<URL>` is the app's URL from the row; `<ID>` is the instance id from **Settings → Target app → App instances**.

## Supervisor environment

| Variable | Default | Meaning |
|---|---|---|
| `ROVERQA_CONTROL_URL` | (required) | Control's URL as this host reaches it |
| `ROVERQA_JOIN_TOKEN` | (none) | Single-use join token; only needed until the credential is stored |
| `ROVERQA_JOIN_TOKEN_FILE` | (none) | Read the join token from this file instead (compose bootstrap writes it). With a file, a credential control no longer knows is dropped and the host joins again once |
| `ROVERQA_STATE_DIR` | `/var/lib/roverqa-host` | Where the host credential is kept. Mount a volume here |
| `ROVERQA_DOCKER_SOCKET` | `/var/run/docker.sock` | Docker Engine socket inside the supervisor container |
| `ROVERQA_AGENT_CONTROL_URL` | `ROVERQA_CONTROL_URL` | Control URL for agent containers (and the doctor), if it differs |
| `ROVERQA_AGENT_NETWORK` | Docker's default bridge | Docker network for agent containers. `self`: the supervisor container's own network (compose) |
| `ROVERQA_AGENT_SHM_MB` | `1024` | `/dev/shm` size of agent containers in MB, 64 to 65536 (Chromium needs more than Docker's 64 MB) |
| `ROVERQA_SELF_CONTAINER` | (found in `/proc`) | This supervisor's container id, for self-update. Set it only if the supervisor can't find its own container |
| `ROVERQA_WARM_APPS` | `1` | [Warm containers](#warm-containers) per project, 0 to 16. `0`: every job starts cold |

> [!NOTE]
> A bad value (a URL that isn't http(s), a non-number `ROVERQA_AGENT_SHM_MB`) stops the supervisor at start with exit code 2 and `bad environment: <VARIABLE>: <reason>` in its log.

Control side: `ROVERQA_HOST_IMAGE` is the image the **Add host** command uses. Both compose stacks set it to `${ROVERQA_IMAGE_PREFIX}/host:${ROVERQA_VERSION}` (from `deploy/compose.base.yml`); without it control uses `roverqa/host:latest`.

The supervisor talks to the Docker Engine API directly and negotiates the API version, so Docker 29 (minimum API 1.44) works.

## Doctor on a host

**Doctor** runs host checks plus `roverqa-agent doctor` in a throwaway container of the agent image with `ROVERQA_DOCTOR_PER_JOB=1`. That skips what control hands out per job (vision endpoint, Claude token) and checks control on the same URL the agents use.

| Detail | Behaviour |
|---|---|
| Output | The supervisor sets `ROVERQA_DOCTOR_JSON=1` and reads the agent's JSON line (`roverqa-agent doctor --json` prints the same), so every detail arrives whole. An agent image older than that prints only the table; the supervisor reads the table then, with details cut at 60 characters |
| Skipped checks | Shown as ok with a detail that starts with `skipped:` |
| Container | Same `HostConfig` as a job container (`Init`, `/dev/shm` size, network), so the browser check sees what a job sees |

## Platforms

| Platform | State |
|---|---|
| `docker` | Supported |
| `manual` | Agents you start yourself with an agent token; shown under the **manual** pseudo-host |
| `windows-native` | Planned. The dashboard shows the option (1 agent per machine), but the native installer is not released yet: its command doesn't work and the host stays pending. Don't pick it |
| `linux-native` | Planned |
