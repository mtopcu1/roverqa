# Agent host (`roverqa-host`)

Turn a machine with Docker into an agent host. One small supervisor container connects **out** to control and starts a fresh agent container for each job, up to the host's max agents. When the job is done, the container is removed.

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
- Each agent container gets its own per-job agent token and the control URL. The Claude token and the job data go straight from control to the agent, never through the supervisor.

> [!WARNING]
> **Access to the Docker socket is root access on the host.** Anyone who controls the supervisor (or control, which tells it what to start) can run any container on this machine. Use dedicated test machines only: no production workloads, no personal data, nothing else important.

## Before you start

| You need | Check with |
|---|---|
| Docker 24 or newer on the host | `docker version` |
| The host can reach control's URL | `curl <CONTROL_URL>/api/v1/health` |
| An agent image for your app (built `FROM roverqa/agent`) that the host can pull or already has | `docker image inspect <AGENT_IMAGE>` |
| The supervisor image `roverqa/host` on the host (step 1) | `docker image inspect roverqa/host` |

## Steps

1. **Build the supervisor image.** In a checkout of this repo (bash, on the host or on a machine that pushes to your registry):

   ```bash
   docker build -f deploy/host/Dockerfile -t roverqa/host .
   ```

   To use a registry, tag and push it (`docker tag roverqa/host <REGISTRY>/roverqa/host:<VERSION>`, then `docker push`). Start control with `ROVERQA_HOST_IMAGE=<REGISTRY>/roverqa/host:<VERSION>` so the Add host command uses that image.

2. **Add the host in the dashboard.** Go to **Hosts → Add host**, pick **Docker**, and enter a name, the max agents, and the agent image. The dashboard shows a command with a join token. The token works **once** and expires after **60 minutes**.

3. **Run the command on the host** (bash). It looks like this:

   ```bash
   docker run -d --name roverqa-host --restart unless-stopped \
     -v /var/run/docker.sock:/var/run/docker.sock \
     -v roverqa-host:/var/lib/roverqa-host \
     -e ROVERQA_CONTROL_URL='<CONTROL_URL>' \
     -e ROVERQA_JOIN_TOKEN='<JOIN_TOKEN>' \
     roverqa/host:latest
   ```

   - `<CONTROL_URL>`: control's URL as this host reaches it, e.g. `http://control.example.internal:8640`.
   - `<JOIN_TOKEN>`: the `rqj_...` token from step 2. On first start the supervisor exchanges it for its own host credential and keeps that in the `roverqa-host` volume. After that the token is no longer needed.

4. **Watch the checklist in the dashboard.** It ticks off: connected → Docker reachable + image present → resources and slots → doctor. When everything is green, the host shows **online** and takes jobs.

## Check it works

On the host (bash):

```bash
docker logs roverqa-host 2>&1 | grep -E '"(joined control|connected to control)"'
```

You should see `joined control` (first start only) and `connected to control`. While a run is going, `docker ps --filter label=io.roverqa.kind=agent` lists one container per job.

## Day-to-day

| In the host menu | What happens |
|---|---|
| Max agents | The new limit applies at once. Running jobs are never stopped. |
| Doctor | Runs host checks plus `roverqa-agent doctor` in a throwaway container of the agent image. The vision endpoint and the Claude token come from control with each job, so the doctor skips those. The first failing check shows up as the fix hint. |
| Update | Re-pulls the agent image. With a version, the supervisor also pulls `roverqa/host:<version>` and replaces its own container (same settings and volume). This is best effort: if it fails, update by hand (`docker pull`, `docker rm -f roverqa-host`, run step 3 again; the volume keeps the credential). |
| Drain | Running jobs finish; no new ones start here. |
| Revoke & remove | The host credential stops working at once. The supervisor and its agents are disconnected, and their jobs fail. On the host, run `docker rm -f roverqa-host` and `docker volume rm roverqa-host`. |

Agents you start by hand (`docker run ... roverqa-agent run` with an agent token) show up under the **manual** pseudo-host.

## Troubleshooting

| Error / symptom | Fix |
|---|---|
| `join failed: unknown or already used join token` | Each token works once. In the dashboard, open the host's menu → **New join token**, and run the new command. |
| `join failed: the join token expired` | Tokens last 60 minutes. Create a new one as above. |
| `no host credential stored and no ROVERQA_JOIN_TOKEN set` | The `roverqa-host` volume is new or was deleted. Create a new join token and run step 3 again. |
| `this host was revoked in the dashboard` | The host was revoked. Remove the container and volume, then add the host again. |
| `control does not know this host credential` | The host was removed in the dashboard. Remove the volume (`docker volume rm roverqa-host`) and enroll again. |
| Host shows **degraded**: "Docker is not reachable" | Mount the socket: `-v /var/run/docker.sock:/var/run/docker.sock`. Check that `docker version` works on the host. |
| Host shows **degraded**: "agent image … is not on this host" | Run `docker login <REGISTRY>` on the host so it can pull, or `docker pull` / `docker load` the image yourself. |
| Agent containers start but jobs never begin | The agents can't reach control on `ROVERQA_CONTROL_URL`. Set `ROVERQA_AGENT_NETWORK` if control runs in a Docker network on this host, or `ROVERQA_AGENT_CONTROL_URL` if agents need another URL. Doctor checks the same URL. |
| Host stays **offline** | Check `docker logs roverqa-host`. The host must reach `<CONTROL_URL>`, including WebSockets (allow `Upgrade` on any proxy in between). |
| `client version 1.43 is too old. Minimum supported API version is 1.44` | The supervisor image predates Docker 29 support. Rebuild or pull a current `roverqa/host` (it asks the engine for its API version). |

## Reference

Supervisor environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `ROVERQA_CONTROL_URL` | (required) | Control's URL as this host reaches it. |
| `ROVERQA_JOIN_TOKEN` | (none) | Single-use join token; only needed until the credential is stored. |
| `ROVERQA_STATE_DIR` | `/var/lib/roverqa-host` | Where the host credential is kept (mode 0600). Mount a volume here. |
| `ROVERQA_DOCKER_SOCKET` | `/var/run/docker.sock` | Docker Engine socket inside the supervisor container. |
| `ROVERQA_AGENT_CONTROL_URL` | `ROVERQA_CONTROL_URL` | Control URL for agent containers (and the doctor), if it differs from the supervisor's. |
| `ROVERQA_AGENT_NETWORK` | Docker's default bridge | Docker network for agent containers. |
| `ROVERQA_AGENT_SHM_MB` | `1024` | `/dev/shm` size of agent containers (Chromium needs more than Docker's 64 MB). |

Labels on the containers the supervisor creates:

| Label | Value |
|---|---|
| `io.roverqa.kind` | `agent` or `doctor` |
| `io.roverqa.host-id` | the host's id (`hst_...`) |
| `io.roverqa.job-id` | the job's id (agent containers) |

On every connect, the supervisor removes agent and doctor containers with its host id whose job control no longer expects.
