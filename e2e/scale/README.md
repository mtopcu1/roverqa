# Scale e2e (real Docker)

Checks App inside the agent on real Docker: control keeps the queue, a host supervisor starts one fresh agent container per job, and a second supervisor that joins mid-run picks up waiting jobs. It needs no network to models and no Claude: the brain is the fake brain from [../README.md](../README.md), and vision is the mock.

```mermaid
flowchart LR
  Check["check.mjs"] -- "REST: run, hosts, jobs" --> Control
  Check -- "docker ps (labels), every 500 ms" --> Docker
  Check -- "createHost + docker run, mid-run" --> Host2["supervisor host-2<br/>max 2"]
  Control -- "place job" --> Host1["supervisor local<br/>max 2 (compose)"]
  Control -- "place job" --> Host2
  Host1 --> A1["agent + TaskBoard<br/>(one per job)"]
  Host2 --> A2["agent + TaskBoard<br/>(one per job)"]
```

It is not part of CI: a run takes about 9 minutes after the image build (5 discovery jobs, then the verification jobs for their findings), too long for the 15-minute `e2e` job. Run it locally before changing placement, the supervisor or `deploy/app-inside-agent.yml`.

## Run it

Needs Docker with the Compose plugin and Node 22 (bash, repo root):

```bash
bash e2e/scale/run.sh
```

You should see one `PASS` line per check and `scale e2e done in …s`. `KEEP=1 bash e2e/scale/run.sh` leaves the stack running: dashboard on `http://localhost:18650`, password in `scale.env`.

`run.sh` builds its own images (`roverqa-e2e-scale/*`), uses the compose project `roverqa-e2e-scale` and port 18650, so it never touches a real stack on the same machine. At the end it removes the second supervisor, every agent container and the stack's volumes.

## What it checks

| Check | Proves |
|---|---|
| at most 2 containers at once per host | `ROVERQA_MAX_AGENTS=2` holds on the compose host and on host-2 |
| every discovery job ran in an agent container | placement starts a container per queued job |
| one fresh container per job | containers = jobs: nothing is reused, verification jobs included |
| no agent containers left after the jobs ended | each container is removed when its job ends |
| host-2 picked up waiting jobs | a supervisor that joins mid-run takes jobs from the queue |
| more than 2 containers at once after host-2 joined | capacity adds up across hosts |
| both hosts report no running agents at the end | control's slot count goes back to 0 |

The result is written to `e2e/test-results/scale.json`. Logs: `scale-compose.log`, `scale-host-2.log` in the same folder.

## Options

| Variable | Default | Meaning |
|---|---|---|
| `E2E_JOBS` | `5` | Discovery jobs in the run |
| `E2E_TIMEOUT_S` | `900` | Give up after this long |
| `KEEP` | `0` | `1` leaves the stack running |
| `E2E_COMPOSE_EXTRA` | none | One more compose file, e.g. to build from a different base image |

## Troubleshooting

| Error | Fix |
|---|---|
| `port is already allocated` | Something else uses 18650. Change `ROVERQA_PORT` in `scale.env`. |
| `timed out waiting for the local host to be online` | `docker logs roverqa-e2e-scale-host-1`. The supervisor needs the Docker socket. |
| Build fails fetching Chromium or Debian packages | The machine can't reach those downloads. Build `roverqa/agent` elsewhere, and pass a compose file with `E2E_COMPOSE_EXTRA` that sets the `agent-base` build to it. |
| Containers left behind after a crash | `docker rm -f $(docker ps -aq --filter label=io.roverqa.kind=agent) roverqa-e2e-scale-host-2` |
