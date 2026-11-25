---
reviewed: 2026-11-25
---

# Add your own app

Point Rover at your own web app instead of the TaskBoard sample: where the app runs, how it resets, which test accounts Rover types, and who the agents pretend to be. For anyone who finished the [quickstart](quickstart.md).

Deeper: [reference/findings.md](reference/findings.md) (why the reset and pinning matter for repro) and [reference/exploration.md](reference/exploration.md).

Pick a mode first: **App at a URL**, **App next to Rover** or **App inside the agent** ([app modes](app-modes.md)). Rover itself (control and the agents) runs in Docker today. Your app doesn't have to. A native Windows agent for desktop apps is planned.

```mermaid
flowchart LR
  subgraph project["Project in control"]
    T["Target app<br/>URL, reset, clock, seed"]
    C["Test credentials<br/>{{cred:name}}"]
    P["Personas"]
    K["Known limits"]
  end
  project -- "per job" --> Agent
  Agent -- "clicks and screenshots" --> App["your app<br/>(fresh, seeded)"]
  Agent -- "reset URL before each repro attempt" --> App
```

## Before you start

Same for all three modes:

| Your app needs | Why |
|---|---|
| To start from fixed demo data | Same steps must give the same screens, or bugs can't be reproduced |
| A reset URL that puts it back to that data | The agent calls it before each repro attempt |
| Test accounts only | Typed credentials and screenshots can end up in public issues |

> [!WARNING]
> Never give Rover real accounts or real customer data. Evidence goes into GitHub issues.

> [!NOTE]
> **What is bootstrap?** A one-shot helper in the compose stack. It runs after control is healthy, on every `docker compose up`, and then exits. Through control's API it stores your keys as secrets and sets the vision endpoint. It creates the project (control seeds the five default personas), the test credentials and the agent's token. With `ROVERQA_START_RUN_MINUTES` set, it also starts a first run. Running it again updates what exists instead of creating duplicates. Everything it does can also be done in the dashboard.

## Steps

### App at a URL

Your app already runs somewhere: your machine, a LAN or tailnet machine, a staging server. "Reachable" means a request from **inside** an agent container gets an answer. Inside a container, `localhost` is the container itself, not your machine.

1. **Pick the app URL as the agents see it:**

   | Your app runs on | `<APP_URL>` |
   |---|---|
   | The machine that runs the compose stack | `http://host.docker.internal:<APP_PORT>`. The app must listen on `0.0.0.0`, not only `127.0.0.1`. Agent hosts don't have this name: use the machine's LAN or tailnet name there. |
   | Another machine on your LAN or tailnet | `http://<APP_HOST>:<APP_PORT>` |
   | A staging server | Its URL, e.g. `https://staging.example.com` |

2. **Point the compose stack at it.** Create `deploy/my-app.yml` (any editor):

   ```yaml
   services:
     bootstrap:
       environment:
         ROVERQA_PROJECT_NAME: <PROJECT_NAME>
         ROVERQA_APP_URL: <APP_URL>
         ROVERQA_CRED_EMAIL: <TEST_EMAIL>
         ROVERQA_CRED_PASSWORD: <TEST_PASSWORD>
     agent:
       environment:
         ROVERQA_APP_URL: <APP_URL>
       extra_hosts:
         - "host.docker.internal:host-gateway"
   ```
   - `<PROJECT_NAME>`: the project name in the dashboard, e.g. `My app`. A new name creates a new project with the five default personas.
   - `<APP_URL>`: from step 1. The `extra_hosts` line makes `host.docker.internal` work on Linux; Docker Desktop has it built in.
   - `<TEST_EMAIL>`, `<TEST_PASSWORD>`: a **test** account. Each `ROVERQA_CRED_<NAME>` becomes the credential `{{cred:<name>}}`.

3. **Start it** (bash, in the repo):

   ```bash
   docker compose -f deploy/docker-compose.yml -f deploy/my-app.yml up -d
   ```

4. **Check the agent reaches the app** (bash, in the repo). The agent image has no `curl`, so this uses Node:

   ```bash
   docker compose -f deploy/docker-compose.yml -f deploy/my-app.yml exec agent node -e 'fetch(process.argv[1]).then((r) => console.log(r.status))' <APP_URL>
   ```

   You should see `200` (or a redirect code). An error means the agents can't reach the app: see [Troubleshooting](#troubleshooting).

5. Continue with [Set up the project](#set-up-the-project).

### App next to Rover

Your app runs as one more service in Rover's compose stack. Agents reach it by its service name.

1. **Add the app to the compose stack.** Create `deploy/my-app.yml` (any editor):

   ```yaml
   services:
     myapp:
       image: <APP_IMAGE>
       restart: unless-stopped
     bootstrap:
       environment:
         ROVERQA_PROJECT_NAME: <PROJECT_NAME>
         ROVERQA_APP_URL: http://myapp:<APP_PORT>
         ROVERQA_CRED_EMAIL: <TEST_EMAIL>
         ROVERQA_CRED_PASSWORD: <TEST_PASSWORD>
     agent:
       environment:
         ROVERQA_APP_URL: http://myapp:<APP_PORT>
   ```
   - `<APP_IMAGE>`: your app's image, started with its demo data.
   - `<APP_PORT>`: the port the app listens on inside its container.
   - `<PROJECT_NAME>`, `<TEST_EMAIL>`, `<TEST_PASSWORD>`: as in [App at a URL](#app-at-a-url).

2. **Start it** (bash, in the repo):

   ```bash
   docker compose -f deploy/docker-compose.yml -f deploy/my-app.yml up -d
   ```

3. **Check the agent reaches the app** (bash, in the repo):

   ```bash
   docker compose -f deploy/docker-compose.yml -f deploy/my-app.yml exec agent node -e 'fetch(process.argv[1]).then((r) => console.log(r.status))' http://myapp:<APP_PORT>
   ```

   You should see `200` (or a redirect code).

4. Continue with [Set up the project](#set-up-the-project).

### App inside the agent

Each agent container starts its own copy of the app. On [agent hosts](agent-hosts.md), every job gets a fresh container, so every job starts from a clean app. The compose stack's one agent container runs every job, so there the app is only fresh after a restart.

1. **Write a start script** next to your app's source, `app-entrypoint.sh` (any editor). It starts the app, waits until it answers, then starts the agent:

   ```sh
   #!/bin/sh
   set -eu
   (cd /opt/app && npm start >/tmp/app.log 2>&1 &)
   i=0
   until node -e 'fetch(process.argv[1]).then(() => process.exit(0), () => process.exit(1))' http://localhost:<APP_PORT>; do
     i=$((i + 1)); [ "$i" -lt 60 ] || { echo "app did not start: /tmp/app.log" >&2; exit 1; }; sleep 1
   done
   exec roverqa-agent-entrypoint "$@"
   ```
   - `<APP_PORT>`: the port your app listens on.

2. **Build an agent image with your app in it.** A Dockerfile (example for a Node app):

   ```dockerfile
   FROM ghcr.io/mtopcu1/roverqa/agent:<VERSION>
   USER root
   COPY --chown=node:node <APP_DIR> /opt/app
   RUN cd /opt/app && npm ci && npm run build
   COPY --chmod=755 <APP_DIR>/app-entrypoint.sh /usr/local/bin/app-entrypoint
   USER node
   ENTRYPOINT ["app-entrypoint"]
   CMD ["run"]
   ```
   - `<VERSION>`: a Rover release tag, the same as control's.
   - `<APP_DIR>`: your app's source folder, relative to the build context.

   Build it with `docker build -t <AGENT_IMAGE> .` and push `<AGENT_IMAGE>` to a registry your hosts can pull from. `deploy/agent-app.Dockerfile` is the compose stack's (empty) version of this stage.

3. **Use it on your hosts:** set `<AGENT_IMAGE>` as each host's agent image ([agent-hosts.md](agent-hosts.md#set-the-agent-image)).

4. Continue with [Set up the project](#set-up-the-project). Set **Ready when this URL answers** to `http://localhost:<APP_PORT>`: hosts hand it to each agent container as the app URL.

## Set up the project

Same for all three modes, except the reset URL in step 2.

1. **Switch to the project** with the project picker at the top of the dashboard sidebar.

2. **Set the reset URL** (bash). The agent calls it with `POST` (then `GET` if that answers 405) before every repro attempt:

   ```bash
   curl -s -X PATCH "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>" -H "authorization: Bearer <API_TOKEN>" -H 'content-type: application/json' -d '{"target": {"reset_url": "<RESET_URL>"}}' | jq .target
   ```
   - `<CONTROL_URL>`, `<API_TOKEN>`: see [Get an API token](settings.md#get-an-api-token).
   - `<PROJECT_ID>`: the project id (`prj_…`), from `GET /api/v1/projects`.
   - `<RESET_URL>`: an endpoint that puts the app back to its seed, as the agent reaches it:

     | Mode | `<RESET_URL>` |
     |---|---|
     | App at a URL | `<APP_URL>/<RESET_PATH>` |
     | App next to Rover | `http://myapp:<APP_PORT>/<RESET_PATH>` |
     | App inside the agent | `http://localhost:<APP_PORT>/<RESET_PATH>`. Each job already starts fresh; this resets between the attempts of one repro job. |

   - `<RESET_PATH>`: your app's reset route. The TaskBoard sample uses `__reset` (with `RESET_ENABLED=1`).

   Bootstrap keeps the reset URL on later `up`s. The dashboard has no field for it yet.

3. **Describe the app in the dashboard**, under **Settings → Target app**:

   | Field | Set it to |
   |---|---|
   | Ready when this URL answers | The app URL as the agents reach it. Agents on [hosts](agent-hosts.md) get this as their app URL. Bootstrap sets it from `ROVERQA_APP_URL` on every `up`. |
   | Frozen app clock, Data seed | What your app pins (shown in issues; flaky findings drop when the app is deterministic) |
   | Known limits | By-design limits in plain words, one per line, e.g. "Exports are disabled in the demo build". Matching suspects are never filed |

4. **Pick personas.** Five defaults are seeded: curious first-time user, impatient power user, keyboard-only user, chaos monkey, careful admin. Edit or add them under **Personas** ([personas.md](personas.md)).

5. **Start a run:** **Runs → New run** opens the fleet on the **Personas** page. Add a row per persona (mode, count, length), then **Start run**.

## Check it works

Same for all three modes when control runs in the compose stack:

```bash
docker compose -f deploy/docker-compose.yml -f deploy/my-app.yml logs bootstrap | grep -E "project|credential"
```

You should see `created project prj_… (<PROJECT_NAME>)` and one `credential {{cred:…}} set` line per test credential. In the dashboard, **Settings → Health** shows the target row `ok`, or `warn` "not reachable from control" when only agents reach the app (always so for **App inside the agent**).

## Troubleshooting

| Mode | Problem | Fix |
|---|---|---|
| All | Agents still test TaskBoard | The `agent` service didn't get the override. Pass both `-f` files on every compose command. |
| All | Many `flaky` or `not_reproduced` findings | The app doesn't start from the same state. Set a reset URL, and pin the clock and data seed. |
| All | Every repro attempt is `inconclusive` ("replay broke at step N") | The reset didn't work: call `<RESET_URL>` from inside an agent container and check the app is back to its seed. |
| All | Agent types `{{cred:email}}` literally | The credential doesn't exist in this project. Check `GET /api/v1/projects/<PROJECT_ID>/credentials`. |
| All | The same by-design behaviour keeps coming back | Add it to **Known limits**, or label the issue `rover:intended` ([findings.md](findings.md)). |
| App at a URL | Reachability check prints `fetch failed` | Inside a container, `localhost` is the container. Use `host.docker.internal` with the `extra_hosts` line, make the app listen on `0.0.0.0`, and allow its port in the machine's firewall. |
| App at a URL | Health: target `not reachable from control` | Expected when only the agents' network reaches the app. Agents open it at job start. |
| App next to Rover | `ENOTFOUND myapp` | The service isn't in the stack. Pass both `-f` files, and check `docker compose … ps myapp`. |
| App inside the agent | Jobs on the host fail with "never connected" | The app didn't start, so the agent didn't either. On the host, `docker run --rm <AGENT_IMAGE> doctor` prints `app did not start` in that case; the start script waits 60 seconds. |
| App inside the agent | Host **degraded**: "no agent image is set" | Set the host's agent image ([agent-hosts.md](agent-hosts.md#set-the-agent-image)). |

More: [troubleshooting.md](troubleshooting.md).
