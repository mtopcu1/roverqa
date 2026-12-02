---
reviewed: 2026-12-02
---

# Agent hosts

Turn a machine with Docker into an agent host, so Rover can run more agents at once. One small supervisor container connects **out** to control and starts a fresh agent container for each job. For anyone scaling Rover past one machine.

Deeper: [reference/hosts.md](reference/hosts.md) (protocol, status machine, container settings, every variable).

The agent image and the app URL depend on where your app runs: **App at a URL**, **App next to Rover** or **App inside the agent** ([app modes](app-modes.md)).

```mermaid
flowchart LR
  Dashboard -- "Add host: join token" --> Control
  Sup["roverqa-host (supervisor)"] -- "dials out: WebSocket" --> Control
  Sup -- "Docker socket" --> Docker[Docker Engine]
  Docker --> A1["agent container (job 1)"]
  Docker --> A2["agent container (job 2)"]
  A1 -- "own agent token" --> Control
  A2 -- "own agent token" --> Control
```

- The supervisor never listens on a port. It only needs to reach control.
- The Claude token, the vision key and the job data go straight from control to each agent, never through the supervisor.
- When a job ends, its container is removed.

> [!WARNING]
> **Access to the Docker socket is root access on the host.** Anyone who controls the supervisor (or control, which tells it what to start) can run any container on this machine. Use dedicated test machines only: no production workloads, no personal data.

## Before you start

| You need | Check with |
|---|---|
| Docker 24 or newer on the host | `docker version` |
| Control's URL as hosts reach it, set as `ROVERQA_PUBLIC_URL` on the control machine ([how](#add-another-machine-in-one-command), step 1). The default, `http://localhost:<ROVERQA_PORT>`, never works: a supervisor container can't reach `localhost`, even on the control machine | The **+ Add host** command shows `ROVERQA_CONTROL_URL='<CONTROL_URL>'` with that URL |
| The host can reach control's URL | `curl <CONTROL_URL>/api/v1/health` |
| An agent image the host can pull or already has, with the Claude CLI added ([which one](#set-the-agent-image)) | `docker run --rm --entrypoint claude <AGENT_IMAGE> --version` |
| The Claude token and vision key in **Settings → Secrets** ([settings.md](settings.md)) | **Settings → Health** |

## Steps

1. **Pick the supervisor image.** The dashboard's command runs the image set in control's `ROVERQA_HOST_IMAGE`. Both compose stacks default it to `ghcr.io/mtopcu1/roverqa/host:<ROVERQA_VERSION>`, and the default `ROVERQA_VERSION=dev` has no published image. Pick one:

   | Option | Do this in `deploy/.env` on the control machine, then run the stack's `up -d` again |
   |---|---|
   | A release | `ROVERQA_VERSION=<VERSION>`: the command pulls `ghcr.io/mtopcu1/roverqa/host:<VERSION>` |
   | Built on the host | Build it there (below), then `ROVERQA_HOST_IMAGE=roverqa/host` |
   | Your registry | Build it (below), tag and push it, then `ROVERQA_HOST_IMAGE=<REGISTRY>/roverqa/host:<VERSION>` |

   To build it (bash, in a checkout of this repo, on the host or on a machine that pushes to your registry):

   ```bash
   docker build -f deploy/host/Dockerfile -t roverqa/host .
   ```

   Check: `docker run --rm roverqa/host version` prints `dev`.

2. **Add the host in the dashboard.** Go to **Settings → Agents & hosts → + Add host**, pick **Docker host**, enter a name and the max agents, then **Create join token**. The dashboard shows a command with the token filled in. The token works **once** and expires after **60 minutes**.

3. **Run the command on the host** (bash). It looks like this:

   ```bash
   docker run -d --name roverqa-host --restart unless-stopped \
     -v /var/run/docker.sock:/var/run/docker.sock \
     -v roverqa-host:/var/lib/roverqa-host \
     -e ROVERQA_CONTROL_URL='<CONTROL_URL>' \
     -e ROVERQA_JOIN_TOKEN='<JOIN_TOKEN>' \
     <HOST_IMAGE>
   ```

   - `<CONTROL_URL>`: control's URL as this host reaches it, e.g. `http://control.example.internal:8640`. If the dashboard shows `http://localhost:…` here, set `ROVERQA_PUBLIC_URL` ([Before you start](#before-you-start)), or edit the URL in the copied command.
   - `<HOST_IMAGE>`: the image from step 1.
   - `<JOIN_TOKEN>`: the `rqj_…` token from step 2. On first start the supervisor swaps it for its own credential, kept in the `roverqa-host` volume.

4. **Set the agent image** ([below](#set-the-agent-image)). Until then the host shows **degraded**: "no agent image is set".

5. **Watch the checklist in the dialog.** It ticks off: connected → Docker reachable + image present → resources and slots → doctor. When everything is green, the host shows **online** and takes jobs.

## Add another machine in one command

For a stack started from `deploy/app-inside-agent.yml` ([App inside the agent](app-modes.md#how-app-inside-the-agent-scales)): this machine already runs a supervisor, so a second machine adds slots. It takes waiting jobs as soon as it's online.

> [!IMPORTANT]
> **More slots only help up to the vision endpoint's Max parallel.** Each vision endpoint runs at most **Max parallel** jobs at once (default **2**), whatever the hosts' free slots. With the default, ten hosts still run two agents. Raise it in **Settings → Vision models** (with compose: `ROVER_VISION_MAX_PARALLEL` in `deploy/.env`), or add a fallback endpoint. Keep it at what a self-hosted server can serve ([Max parallel](vision-model-setup.md#max-parallel-and-a-fallback-endpoint)).

1. **Let the new machine reach control.** On the control machine, set these in `deploy/.env` and run the stack's `up -d` again:

   ```bash
   ROVERQA_BIND=<PRIVATE_IP>
   ROVERQA_PUBLIC_URL=http://<PRIVATE_IP>:8640
   ```
   - `<PRIVATE_IP>`: the control machine's LAN or tailnet IP. Never `0.0.0.0` on a public server.

2. **Put the agent image on the new machine** (bash, in a checkout of this repo, on the new machine). For the sample, build it there, on top of your image with the Claude CLI: first create `../roverqa-agent-claude/Dockerfile` as in [Add the Claude CLI to the agent image](quickstart.md#add-the-claude-cli-to-the-agent-image) step 2, then:

   ```bash
   docker build -f deploy/agent.Dockerfile -t roverqa/agent . && docker build -t roverqa-agent-claude ../roverqa-agent-claude && docker build -f deploy/agent-taskboard.Dockerfile --build-arg BASE_IMAGE=roverqa-agent-claude -t roverqa/agent-taskboard:dev .
   ```

   To skip building the base, write `FROM ghcr.io/mtopcu1/roverqa/agent:<VERSION>` in that Dockerfile and drop the first build. For your own app, `docker pull` your image from your registry instead.

3. **Join** (bash, on the new machine). One command creates the host in control and starts its supervisor:

   ```bash
   TOKEN=$(curl -fsS -X POST '<CONTROL_URL>/api/v1/hosts' -H 'authorization: Bearer <API_TOKEN>' -H 'content-type: application/json' -d '{"name": "<HOST_NAME>", "platform": "docker", "max_agents": <MAX_AGENTS>, "agent_image": "<AGENT_IMAGE>"}' | jq -r .join_token.secret) && docker run -d --name roverqa-host --restart unless-stopped -v /var/run/docker.sock:/var/run/docker.sock -v roverqa-host:/var/lib/roverqa-host -e ROVERQA_CONTROL_URL='<CONTROL_URL>' -e ROVERQA_JOIN_TOKEN="$TOKEN" <HOST_IMAGE>
   ```
   - `<CONTROL_URL>`: `http://<PRIVATE_IP>:8640` from step 1.
   - `<API_TOKEN>`: see [Get an API token](settings.md#get-an-api-token).
   - `<HOST_NAME>`: the name in the dashboard, e.g. `worker-2`.
   - `<MAX_AGENTS>`: agent containers this machine runs at once, e.g. `2`. Change it later in the dashboard.
   - `<AGENT_IMAGE>`: `roverqa/agent-taskboard:dev` for the sample, or your image.
   - `<HOST_IMAGE>`: the supervisor image: `ghcr.io/mtopcu1/roverqa/host:<VERSION>` (the same release as control), or `roverqa/host` built as in [Steps](#steps) step 1.

Check: **Settings → Agents & hosts** shows `<HOST_NAME>` **online** within seconds, and its running containers while jobs run. The [Check it works](#check-it-works) command works on this machine too.

> [!TIP]
> The dashboard's **+ Add host** does the same in two steps (create the token, then run the command it shows) and sets the agent image afterwards ([below](#set-the-agent-image)).

## Set the agent image

The dashboard has no field for it yet, so set it with the API (bash). Same for all three modes; only `<AGENT_IMAGE>` differs:

```bash
curl -s -X PATCH "<CONTROL_URL>/api/v1/hosts/<HOST_ID>" -H "authorization: Bearer <API_TOKEN>" -H 'content-type: application/json' -d '{"agent_image": "<AGENT_IMAGE>"}' | jq .agent_image
```
- `<HOST_ID>`: the host's id (`hst_…`), from `GET /api/v1/hosts`.
- `<API_TOKEN>`: see [Get an API token](settings.md#get-an-api-token).
- `<AGENT_IMAGE>`: per mode, below.

Each agent container gets **Ready when this URL answers** (**Settings → Target app**) as its app URL.

### App at a URL

- `<AGENT_IMAGE>`: your agent image with the Claude CLI, built `FROM ghcr.io/mtopcu1/roverqa/agent:<VERSION>` (`<VERSION>`: the same release as control). Rover's own image does not include the CLI: [add it](quickstart.md#add-the-claude-cli-to-the-agent-image).
- **Ready when this URL answers**: the app's URL as this host's containers reach it. They run on Docker's default bridge, without `host.docker.internal` on Linux: use a LAN or tailnet name or IP.

### App next to Rover

Works only for a host on the machine that runs the compose stack. Agent hosts on other machines can't reach the stack's services: publish the app's port and use **App at a URL** instead.

- `<AGENT_IMAGE>`: your agent image with the Claude CLI, as above.
- Run the supervisor in step 3 on the stack's network instead (bash), so it and its agent containers reach `control` and `myapp` by name:

  ```bash
  docker run -d --name roverqa-host --restart unless-stopped --network roverqa_default \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v roverqa-host:/var/lib/roverqa-host \
    -e ROVERQA_CONTROL_URL='http://control:8640' \
    -e ROVERQA_AGENT_NETWORK=roverqa_default \
    -e ROVERQA_JOIN_TOKEN='<JOIN_TOKEN>' \
    <HOST_IMAGE>
  ```
  - `roverqa_default`: the compose stack's network (project `roverqa`). Check with `docker network ls`.
  - `<HOST_IMAGE>`: the supervisor image from [Steps](#steps) step 1.
- **Ready when this URL answers**: `http://myapp:<APP_PORT>`, as in [add-your-app.md](add-your-app.md#app-next-to-rover).

### App inside the agent

- `<AGENT_IMAGE>`: your image with the app in it ([add-your-app.md](add-your-app.md#app-inside-the-agent)), pushed to a registry this host can pull from. Build it on your image with the Claude CLI ([add it](quickstart.md#add-the-claude-cli-to-the-agent-image)).
- **Ready when this URL answers**: `http://localhost:<APP_PORT>`.

## Check it works

```bash
docker logs roverqa-host 2>&1 | grep -E '"(joined control|connected to control)"'
```

You should see `joined control` (first start only) and `connected to control`. While a run is going, `docker ps --filter label=io.roverqa.kind=agent` lists one container per job.

**Settings → Health → Hosts** turns `ok` once every host you added is **online**. It names each host that isn't, with the reason and the fix from the host menu.

Each host also checks the target app from where its agents run, every minute and when a job starts. Within a minute, each **Target app** row on **Settings → Health** reads "checked by host <HOST_NAME>, N s ago". `<HOST_NAME>` is the name on **Settings → Agents & hosts**. How the check works: [app health](reference/hosts.md#app-health).

## Day-to-day

Each host row in **Settings → Agents & hosts** has a menu:

| Action | What happens |
|---|---|
| Set max agents | The new limit applies at once. Running jobs are never stopped. `0` takes no jobs. |
| Run doctor | Host checks plus `roverqa-agent doctor` in a throwaway agent container. The first failing check shows up as the fix hint. |
| Update | Re-pulls the agent image. To update the supervisor itself: `docker pull` (or rebuild) `roverqa/host`, `docker rm -f roverqa-host`, run step 3 again (the volume keeps the credential). A remote update only accepts a new tag of the image the supervisor already runs from. The row's **Version** column shows how the last update went: in progress, `Updated: now <VERSION>`, or `Update failed: <REASON>`. |
| Drain | Running jobs finish; no new ones start here. |
| Revoke & remove | The credential stops working at once; the host's jobs fail. On the host: `docker rm -f roverqa-host && docker volume rm roverqa-host`. |

## Slots in the Launch sheet

Each host can run as many agents at once as its **max agents**: one slot per agent. The sidebar shows the slots of every host that can take an agent now, with "N of M free". The **Where** part of the Launch sheet shows them per host:

| Square | Means |
|---|---|
| Filled (accent) | An agent is running a job here |
| Filled (violet) | A verification (repro) job is running here |
| Highlighted | An agent from this launch starts here now |
| Dashed | An agent from this launch has to wait for a free slot |
| Outline | Free |
| Violet outline | Kept free for verification ([reserved slots](#reserved-slots)) |

- Offline, draining and degraded hosts are listed but their slots don't count.
- A job that ended holds its slot until its container is gone (it is stopping). Dispatch, the sidebar and the health checks all count it that way.
- A host that stays offline for 3 minutes gives up its running jobs: it crashed, rebooted or lost its network. The jobs go back to the queue and start again on a host with a free slot. What they recorded so far stays. A host back within 3 minutes keeps its jobs.
- A job that loses its agent 3 times fails with `lost its agent 3 times: …`. A loss is a lost host, a container that did not start or never appeared, or an agent that restarted without the job. Losses don't count as agent rejections.
- The **manual** host has one slot per agent you started by hand.
- Change a host's limit in **Settings → Agents & hosts**: host menu → **Set max agents**. The sheet links there ("Limits: Settings › Hosts").

## Reserved slots

A suspect needs verification jobs (replays and cause analysis). Control always starts queued verification jobs before new agents, but it never stops a running job to make room. To keep a repro from waiting until an agent finishes, control keeps slots free for verification.

A burst of verification jobs could still hold discovery back for a long time. So after `verification_burst` verification jobs start in a row while a discovery or mission job waits, that job takes the next free slot, reserved or not.

```mermaid
flowchart LR
  F[A slot is free] --> B{"verification_burst verification jobs<br/>in a row while a new agent waits?"}
  B -- yes --> RB[Start the waiting agent]
  B -- no --> V{Verification job queued?}
  V -- yes --> RV[Start it]
  V -- no --> R{Free slots > reserved?}
  R -- yes --> RD[Start the next new agent]
  R -- no --> W[Keep the slot free]
```

| Setting | Default | Where |
|---|---|---|
| `reserve_verification_slots` | `1` | **Settings → Agents & hosts → Slots kept for verification**, or **Launch → More options → Keep 1 slot for verification** |
| `verification_burst` | `3` | **Settings → Agents & hosts → Slots kept for verification → Verification jobs in a row before waiting discovery** |
| `engine_lead_suspects_per_screen` | `5` | **Settings → Agents & hosts → Slots kept for verification → Engine leads verified per run and screen**. With an [engine](reference/engine-contract.md#leads), at most this many of its leads per run and screen go to verification |

- The reserve only applies when the hosts that count have 2 or more slots together. With 1 slot, agents use it.
- `reserve_verification_slots: 0` turns the reserve off: launches can use every slot.
- `verification_burst: 0` lets verification always go first.
- The count of verification jobs in a row restarts when a discovery or mission job starts, and when control restarts.

## Hosts on macOS or Windows

A Mac or a Windows PC with Docker Desktop can be an agent host. Set Docker Desktop up as in the [quickstart](quickstart.md#set-up-docker-first) first.

| Topic | What differs |
|---|---|
| Commands | The bash commands on this page run unchanged in zsh. In PowerShell, put the step 3 command on one line (PowerShell doesn't continue lines with `\`). The one-command join needs bash and `jq`: on Windows, use **+ Add host** in the dashboard instead |
| Docker socket | `-v /var/run/docker.sock:/var/run/docker.sock` works as is, on Windows too: Docker Desktop answers that path |
| Apple Silicon | Agent containers run arm64 images. Release images have arm64 builds; an image you build on the Mac is arm64. An image built for amd64 only fails with `no matching manifest for linux/arm64` |
| Memory | Docker Desktop's memory limit is shared by every agent on the host: fit **max agents** to it |
| Sleep | A sleeping laptop stops its agents and shows **offline**. Keep it awake while it takes jobs |

## Other ways to run agents

| Way | When | How |
|---|---|---|
| App inside the agent stack | One machine, a fresh app per job | `deploy/app-inside-agent.yml` runs control and a supervisor for this machine ([quickstart](quickstart.md#recommended-a-fresh-app-for-every-job)) |
| Compose agent | One machine, trying Rover | Already in the [quickstart](quickstart.md) |
| Manual agent | You start containers yourself | **Add host → Manual** creates an agent token; run your agent image with `ROVERQA_CONTROL_URL`, `ROVERQA_AGENT_TOKEN`, `ROVERQA_APP_URL`. It shows up under the **manual** host |
| Windows | Desktop apps on Windows | Planned. The dashboard lists it, but the native installer is not released yet and its command doesn't work: don't pick it |

## Troubleshooting

| Error / symptom | Fix |
|---|---|
| `join failed: unknown or already used join token` | Each token works once. Host still **pending**: get a new one (below) and run the command again. Host already joined once (the volume was deleted, or the old command ran again): **Revoke & remove** it, `docker volume rm roverqa-host`, then **+ Add host** again. |
| `join failed: the join token expired` | Tokens last 60 minutes. Get a new one (below). |
| `no host credential stored and no ROVERQA_JOIN_TOKEN set` | The `roverqa-host` volume is new or was deleted. The host already joined, so a new join token is refused: **Revoke & remove** it in the dashboard, then **+ Add host** and run step 3 again. |
| `the stored credential is for <OLD_URL>, but ROVERQA_CONTROL_URL is <NEW_URL>` | The host joined control at another URL. Set `ROVERQA_CONTROL_URL` back to `<OLD_URL>` (a trailing slash or upper case doesn't matter). Moved control for good: **Revoke & remove** the old host, then **+ Add host** and run the new command. |
| `join failed: <URL>/api/v1/host/join did not answer like Rover control (HTTP …)` | `ROVERQA_CONTROL_URL` doesn't point at control: a path such as `/api`, the wrong port, or a login page in front of it. Use control's base URL, the one in the **Add host** command. |
| `the stored host credential was unreadable (moved to …)` | The credential file was cut short (for example by a power loss). A host started with the dashboard's command can't join again with its used token: **Revoke & remove** the host and add it again. In the app-inside-agent stack, run `docker compose -f deploy/app-inside-agent.yml up bootstrap` instead: it writes a fresh token. |
| `could not save the host credential to … (is the disk full?)` | The host joined and keeps working, but its credential isn't on disk yet. Free space under the state dir (`df -h`); the supervisor saves it with the next heartbeat and logs `saved the host credential`. Don't restart it before that, or it has to be added again. |
| `this host was revoked in the dashboard` | Remove the container and volume, then add the host again. |
| `control does not know this host credential` | The host was removed in the dashboard. `docker volume rm roverqa-host` and enroll again. |
| **degraded**: `Docker is not reachable: connect ENOENT <SOCKET>` | The socket isn't in the supervisor container. Mount it (`-v /var/run/docker.sock:<SOCKET>`); check `docker version` on the host. The supervisor logs `Docker is not reachable` with the same fix. |
| **degraded**: `Docker is not reachable: connect EACCES <SOCKET>` | The supervisor may not use the socket. Run it as root, or add it to the socket's group (`--group-add $(ls -nL /var/run/docker.sock \| awk '{print $4}')`); with rootless Docker, mount that user's socket. |
| **degraded**: `agent doctor: network <NAME> not found`, or jobs fail with it | `ROVERQA_AGENT_NETWORK` names a network that doesn't exist on this host. Set it to one from `docker network ls`, or to `self` for the supervisor's own network. |
| **degraded**: "no agent image is set" | [Set the agent image](#set-the-agent-image). |
| **degraded**: "agent: Claude CLI installed: claude not found" | The agent image has no `claude`: Rover's agent image does not include it. Build your image with it ([Add the Claude CLI to the agent image](quickstart.md#add-the-claude-cli-to-the-agent-image)), then [set it](#set-the-agent-image) as the agent image. |
| **degraded**: "agent image … is not on this host" | `docker login <REGISTRY>` on the host so it can pull, or `docker pull` / `docker load` the image yourself. |
| The supervisor exits at start with `bad environment: <VARIABLE>: …` | A variable has a value the supervisor can't use, such as `ROVERQA_AGENT_SHM_MB=2g`. Fix that variable (see the [supervisor environment](reference/hosts.md#supervisor-environment)) and start the container again. |
| **degraded**: "Docker is not reachable: Docker did not answer within 5 s" | The daemon is up but hung (for example a stuck storage driver, or a full `/var/lib/docker`). Check `timeout 10 docker ps` and `journalctl -u docker` on the host; restart Docker if it stays hung. |
| Jobs fail with "Docker on this host has been unreachable for N min" | Docker on the host stopped answering for more than 6 min. Check `systemctl status docker` on the host. Restart with `"live-restore": true` in `/etc/docker/daemon.json` to keep agent containers through a daemon restart. |
| Jobs go back to the queue with `agent container did not start: … still being pulled after 150 s`, or **Run doctor** or **Update** fails with it | The first pull of a large image takes longer than control waits. The pull goes on in the background, and the next start, doctor run or update uses it. A job fails only after 3 such losses. To avoid the wait, `docker pull <AGENT_IMAGE>` on the host first. |
| Jobs fail with `control rejected the agent: protocol <N> is not supported` | The agent image doesn't match control's version. Rebuild your agent image `FROM` the `roverqa/agent` tag that matches control, then set it on the host ([Set the agent image](#set-the-agent-image)). Control logs `agent rejected` with the reason. |
| Jobs fail with `control rejected the agent: missing or invalid agent token` | The per-job token was refused. Check that the host's clock and control's clock agree (`date -u` on both), then start the job again. |
| Jobs fail with "never connected" after 3 minutes | The agents can't reach control on `ROVERQA_CONTROL_URL`. Set `ROVERQA_AGENT_NETWORK` if control runs in a Docker network on this host, or `ROVERQA_AGENT_CONTROL_URL` if agents need another URL. Doctor checks the same URL. |
| Health: Hosts `fail` or `warn`: `<HOST>: the supervisor is not connected` | The host can't reach control or its container stopped. On that machine: `docker ps` and `docker logs roverqa-host`. The Agents row then points at the same host. |
| Health: Target app `not reachable from <HOST> (…)` | That host can't reach the app from its agent network. Run `curl -i <APP_URL>` on that host from a container on the agent network ([app health](reference/hosts.md#app-health)). |
| Health: Agents `warn`, late heartbeat, fix `docker logs … roverqa-agent-<JOB_ID>` | Run that command on the agent's host: the agent container is named after its job. |
| Host stays **offline** | `docker logs roverqa-host`. The host must reach `<CONTROL_URL>`, including WebSockets (allow `Upgrade` on any proxy in between). When control turns the host away, control's log has `host rejected` with the reason. |
| `client version 1.43 is too old` | The supervisor image predates Docker 29 support. Rebuild `roverqa/host` from a current checkout. |
| Version column says `Update failed: …` | The supervisor couldn't pull or restart. The reason follows the colon; fix it (often `docker login <REGISTRY>` on the host), then run **Update** again. |
| Version column says `Update failed: update to <VERSION> rolled back: still <OLD>` | The new supervisor started but didn't stay up, and the old one came back. Check the new supervisor's output: `docker logs roverqa-host`. Fix the cause, then run **Update** again. |
| Version column says `Update failed: no hello from the supervisor within 10 min …` | No supervisor connected after the restart. On the host, check `docker ps -a` for the supervisor container and start it again, or set it up again with step 3. |
| Version shows `dev` | The image was built locally, without a version. Release images show `<VERSION> (<COMMIT>)`. |
| Jobs stay queued while hosts show free slots: "every vision endpoint it may use is at its Max parallel" | Raise **Max parallel** in **Settings → Vision models**, or set a fallback endpoint ([Max parallel](vision-model-setup.md#max-parallel-and-a-fallback-endpoint)). Free host slots don't help past it. |
| Agent steps fail with vision `401` | The vision key isn't a secret yet. Store it in **Settings → Secrets** and pick it in **Settings → Vision models** ([settings.md](settings.md)). |

New join token, only while the host is **pending** (it has never joined; control answers `409 the host is already enrolled` otherwise). For a host that joined before, **Revoke & remove** it and add it again. Bash:

```bash
curl -s -X POST "<CONTROL_URL>/api/v1/hosts/<HOST_ID>/join-token" -H "authorization: Bearer <API_TOKEN>" | jq
```
- `<HOST_ID>`: the host's id (`hst_…`), from `GET /api/v1/hosts`.
- `<API_TOKEN>`: see [Get an API token](settings.md#get-an-api-token).

More: [troubleshooting.md](troubleshooting.md).
