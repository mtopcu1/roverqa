# Add your own app

Point Rover at your own web app instead of the TaskBoard sample: where the app runs, how it resets, which test accounts Rover types, and who the agents pretend to be. For anyone who finished the [quickstart](quickstart.md).

Deeper: [reference/findings.md](reference/findings.md) (why the reset and pinning matter for repro) and [reference/exploration.md](reference/exploration.md).

Rover itself (control and the agents) runs in Docker today. Your app doesn't have to: it only needs a URL the agents can reach. A native Windows agent for desktop apps is planned.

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
  Control -- "reset before each repro attempt" --> App
```

## Where does your app run?

| | Your app | Back to its seed before a repro by | Pick it when |
|---|---|---|---|
| [A](#a-your-app-already-runs-somewhere) | Already runs somewhere: your machine, a LAN or tailnet machine, a staging URL. No container for the app. | A reset URL | You're trying Rover out. **Start here.** |
| [B](#b-your-app-as-a-container-next-to-rover) | A container next to Rover in the compose stack | A reset URL | You want clean repros on one machine |
| [C](#c-your-app-inside-each-agents-container) | Inside each agent's container, on [agent hosts](agent-hosts.md) | A fresh container per job | You want clean repros without a reset hook |

## Before you start

| Your app needs | Why |
|---|---|
| A URL the agent containers reach (A, B), or to run inside the agent image (C) | Agents open the app in their own browser |
| To start from fixed demo data | Same steps must give the same screens, or bugs can't be reproduced |
| A reset: a reset URL, or a fresh container per job | Repro attempts start from the seed |
| Test accounts only | Typed credentials and screenshots can end up in public issues |

> [!WARNING]
> Never give Rover real accounts or real customer data. Evidence goes into GitHub issues.

> [!NOTE]
> **What is bootstrap?** A one-shot helper in the compose stack. It runs after control is healthy, on every `docker compose up`, and then exits. Through control's API it stores your keys as secrets and sets the vision endpoint. It creates the project (control seeds the five default personas), the test credentials and the agent's token. With `ROVERQA_START_RUN_MINUTES` set, it also starts a first run. Running it again updates what exists instead of creating duplicates. Everything it does can also be done in the dashboard.

## A. Your app already runs somewhere

"Reachable from the agent containers" means a request from **inside** an agent container gets an answer. Inside a container, `localhost` is the container itself, not your machine.

1. **Pick the app URL as the agents see it:**

   | Your app runs on | `<APP_URL>` |
   |---|---|
   | The machine that runs Docker | `http://host.docker.internal:<APP_PORT>`. The app must listen on `0.0.0.0`, not only `127.0.0.1`. |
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

## B. Your app as a container next to Rover

1. **Add the app to the compose stack.** Create `deploy/my-app.yml` (any editor):

   ```yaml
   services:
     myapp:
       image: <APP_IMAGE>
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
   - `<PROJECT_NAME>`, `<TEST_EMAIL>`, `<TEST_PASSWORD>`: as in [path A](#a-your-app-already-runs-somewhere).

2. **Start it** (bash, in the repo):

   ```bash
   docker compose -f deploy/docker-compose.yml -f deploy/my-app.yml up -d --build
   ```

3. Continue with [Set up the project](#set-up-the-project).

## C. Your app inside each agent's container

For [agent hosts](agent-hosts.md), each job gets a fresh agent container. Put the app in it, and every job starts from a clean app without a reset hook.

1. **Build a second stage on the agent image** (example for a Node app):

   ```dockerfile
   FROM roverqa/agent
   USER root
   COPY --chown=node:node <APP_DIR> /opt/app
   RUN cd /opt/app && npm ci && npm run build
   RUN printf '#!/bin/sh\n(cd /opt/app && npm start >/tmp/app.log 2>&1 &)\nexec roverqa-agent-entrypoint "$@"\n' > /usr/local/bin/app-entrypoint && chmod +x /usr/local/bin/app-entrypoint
   USER node
   ENTRYPOINT ["app-entrypoint"]
   CMD ["run"]
   ```
   - `<APP_DIR>`: your app's source folder, relative to the build context.

   `deploy/agent-app.Dockerfile` is the compose stack's (empty) version of this stage.

2. **Use it on your hosts:** set this image as the host's agent image ([agent-hosts.md](agent-hosts.md)).

3. Continue with [Set up the project](#set-up-the-project), with **Ready when this URL answers** set to `http://localhost:<APP_PORT>`. Skip the reset hook.

## Set up the project

1. **Switch to the project** with the project picker at the top of the dashboard sidebar.

2. **Set the reset hook** (A and B; bash). Control calls it with `POST` (then `GET` if that answers 405) before every repro attempt:

   ```bash
   curl -s -X PATCH "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>" -H "authorization: Bearer <API_TOKEN>" -H 'content-type: application/json' -d '{"target": {"reset_url": "<RESET_URL>"}}' | jq .target
   ```
   - `<CONTROL_URL>`, `<API_TOKEN>`: see [Get an API token](settings.md#get-an-api-token).
   - `<PROJECT_ID>`: the project id (`prj_…`), from `GET /api/v1/projects`.
   - `<RESET_URL>`: an endpoint that puts the app back to its seed, as the agent reaches it, e.g. `<APP_URL>/__reset`.

3. **Describe the app in the dashboard**, under **Settings → Target app**:

   | Field | Set it to |
   |---|---|
   | Ready when this URL answers | The app URL. Agents on [hosts](agent-hosts.md) get this as their app URL. Bootstrap sets it from `ROVERQA_APP_URL` on every `up`. |
   | Frozen app clock, Data seed | What your app pins (shown in issues; flaky findings drop when the app is deterministic) |
   | Known limits | By-design limits in plain words, one per line, e.g. "Exports are disabled in the demo build". Matching suspects are never filed |

4. **Pick personas.** Five defaults are seeded: curious first-time user, impatient power user, keyboard-only user, chaos monkey, careful admin. Edit or add them under **Personas** ([personas.md](personas.md)).

5. **Start a run:** **Runs → New run** opens the fleet on the **Personas** page. Add a row per persona (mode, count, length), then **Start run**.

## Check it works

```bash
docker compose -f deploy/docker-compose.yml -f deploy/my-app.yml logs bootstrap | grep -E "project|credential"
```

You should see `created project prj_… (<PROJECT_NAME>)` and one `credential {{cred:…}} set` line per test credential. In the dashboard, **Settings → Health** shows the target row `ok` (or `warn` "not reachable from control" when only agents can reach the app: that's fine).

## Troubleshooting

| Problem | Fix |
|---|---|
| Agents still test TaskBoard | The `agent` service didn't get the override. Pass both `-f` files on every compose command. |
| Reachability check prints `fetch failed` | Inside a container, `localhost` is the container. Use `host.docker.internal` with the `extra_hosts` line, make the app listen on `0.0.0.0`, and allow its port in the machine's firewall. |
| Health: target `not reachable from control` | Expected when only the agent network reaches the app. Agents check it at job start. |
| Many `flaky` or `not_reproduced` findings | The app doesn't start from the same state. Add a reset URL, and pin the clock and data seed. |
| Every repro attempt is `path_failed` | The reset didn't work: call `<RESET_URL>` by hand and check the app is back to its seed. |
| Agent types `{{cred:email}}` literally | The credential doesn't exist in this project. Check `GET /api/v1/projects/<PROJECT_ID>/credentials`. |
| The same by-design behaviour keeps coming back | Add it to **Known limits**, or label the issue `rover:intended` ([findings.md](findings.md)). |

More: [troubleshooting.md](troubleshooting.md).
