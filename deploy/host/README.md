# Agent host image (`roverqa/host`)

The Dockerfile for `roverqa-host`, the supervisor that turns a machine with Docker into an agent host. It dials out to control and starts one agent container per job.

| Read | For |
|---|---|
| [docs/agent-hosts.md](../../docs/agent-hosts.md) | Set up a host: build, Add host, join token, troubleshooting |
| [docs/reference/hosts.md](../../docs/reference/hosts.md) | Protocol, host status, container settings, every variable |

## Build

In a checkout of this repo (bash, repo root):

```bash
docker build -f deploy/host/Dockerfile -t roverqa/host .
```

## Check it works

```bash
docker run --rm roverqa/host version
```

You should see `dev` for a local build. A release image prints `<VERSION> (<COMMIT>)`.
