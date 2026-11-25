# @roverqa/host

The agent-host supervisor, `roverqa-host`. It dials out to control, enrolls once with a join token, and starts one agent container per job through the local Docker Engine API. It never sees secrets.

User guide: [docs/agent-hosts.md](../../docs/agent-hosts.md). Deeper: [docs/reference/hosts.md](../../docs/reference/hosts.md).

## Run it from source

```bash
ROVERQA_CONTROL_URL=<CONTROL_URL> ROVERQA_JOIN_TOKEN=<JOIN_TOKEN> pnpm --filter @roverqa/host cli run
```
- `<CONTROL_URL>`: control's URL as this machine reaches it.
- `<JOIN_TOKEN>`: from **Settings → Agents & hosts → + Add host → Docker host → Create join token**. Only needed on the first start; the host credential is then kept in `ROVERQA_STATE_DIR`.

In production, run the image instead (see [deploy/host/README.md](../../deploy/host/README.md)).

## Check it works

```bash
pnpm --filter @roverqa/host cli version
```

You should see the package version, e.g. `0.1.0`.

## Reference

| Command | What |
|---|---|
| `roverqa-host [run]` | Join on first start, then serve control (default) |
| `roverqa-host version` | Print the version |
| `roverqa-host help` | Print usage and environment variables |

| Variable | Default | What |
|---|---|---|
| `ROVERQA_CONTROL_URL` | required | Control's URL as this host reaches it |
| `ROVERQA_JOIN_TOKEN` | none | One-time join token, first start only |
| `ROVERQA_STATE_DIR` | see `roverqa-host help` | Where the host credential is kept |
| `ROVERQA_DOCKER_SOCKET` | see `roverqa-host help` | Docker Engine socket |
| `ROVERQA_AGENT_CONTROL_URL` | `ROVERQA_CONTROL_URL` | Control's URL as agent containers reach it |
| `ROVERQA_AGENT_NETWORK` | none | Docker network for agent containers |
| `ROVERQA_AGENT_SHM_MB` | `1024` | `/dev/shm` size of agent containers |

| Source | What |
|---|---|
| `src/supervisor.ts` | Enrollment, WebSocket to control, job → container lifecycle |
| `src/docker.ts` | Minimal Docker Engine API client over the unix socket |
| `src/doctor.ts` | Host checks reported to control |
