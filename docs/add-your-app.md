---
reviewed: 2026-12-02
---

# Add your own app

Point Rover at your own web app instead of the TaskBoard sample. This page covers where the app runs, how it resets, which test accounts Rover types, and who the agents pretend to be. For anyone who finished the [quickstart](quickstart.md).

Deeper: [reference/findings.md](reference/findings.md) (why the reset and pinning matter for repro) and [reference/exploration.md](reference/exploration.md).

Pick a mode first: **App at a URL**, **App next to Rover** or **App inside the agent** ([app modes](app-modes.md)).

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
  Agent -- "reset URL before each session and repro attempt" --> App
```

## Before you start

Same for all three modes:

| Your app needs | Why |
|---|---|
| To start from fixed demo data | Same steps must give the same screens, or bugs can't be reproduced |
| A reset URL that puts it back to that data | The agent calls it before every session and every repro attempt ([fresh start](app-modes.md#fresh-start)) |
| One copy per agent, to run agents in parallel | Agents change data; two agents on one app see each other's changes ([one app per agent](app-modes.md#one-app-per-agent)) |
| Test accounts only | Typed credentials and screenshots can end up in public issues |

> [!WARNING]
> Never give Rover real accounts or real customer data. Evidence goes into GitHub issues.

> [!NOTE]
> **What is bootstrap?** A one-shot helper in the compose stack. It runs after control is healthy, on every `docker compose up`, and then exits. Through control's API it stores your keys as secrets and sets the vision endpoint. It creates the project (control seeds the preset cast of ten personas), the test credentials and the agent's token. In the App inside the agent stack it creates the host's join token instead. With `ROVERQA_START_RUN_MINUTES` set, it also starts a first run. Running it again updates what exists instead of creating duplicates. Everything it does can also be done in the dashboard.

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
         ROVERQA_APP_MODE: at_url
         ROVERQA_APP_URL: <APP_URL>
         ROVERQA_APP_RESET_URL: <RESET_URL>
         ROVERQA_CRED_EMAIL: <TEST_EMAIL>
         ROVERQA_CRED_PASSWORD: <TEST_PASSWORD>
     agent:
       environment:
         ROVERQA_APP_URL: <APP_URL>
       extra_hosts:
         - "host.docker.internal:host-gateway"
   ```
   - `<PROJECT_NAME>`: the project name in the dashboard, e.g. `My app`. A new name creates a new project with the preset cast of ten personas.
   - `<APP_URL>`: from step 1. The `extra_hosts` line makes `host.docker.internal` work on Linux; Docker Desktop has it built in.
   - `<RESET_URL>`: the URL that puts the app back to its seed, e.g. `<APP_URL>/__reset` ([reset URL](#set-up-the-project)). Leave the line out if the app has none.
   - `<TEST_EMAIL>`, `<TEST_PASSWORD>`: a **test** account. Each `ROVERQA_CRED_<NAME>` becomes the credential `{{cred:<name>}}`. If the app shows a value back (a search that repeats it, a profile page), Rover records `{{cred:<name>}}` instead; values under 4 characters are not replaced there, so use longer ones.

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
         ROVERQA_APP_RESET_URL: http://myapp:<APP_PORT>/<RESET_PATH>
         ROVERQA_CRED_EMAIL: <TEST_EMAIL>
         ROVERQA_CRED_PASSWORD: <TEST_PASSWORD>
     agent:
       environment:
         ROVERQA_APP_URL: http://myapp:<APP_PORT>
   ```
   - `<APP_IMAGE>`: your app's image, started with its demo data.
   - `<APP_PORT>`: the port the app listens on inside its container.
   - `<RESET_PATH>`: your app's reset route, e.g. `__reset`.
   - `<PROJECT_NAME>`, `<TEST_EMAIL>`, `<TEST_PASSWORD>`: as in [App at a URL](#app-at-a-url).

   This runs one app, so jobs run one at a time. For more agents, see [Give Rover several app instances](#give-rover-several-app-instances).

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

Every job gets its own agent container with its own copy of your app, started fresh and removed when the job ends. The stack `deploy/app-inside-agent.yml` does this for TaskBoard ([quickstart](quickstart.md#recommended-a-fresh-app-for-every-job)); these steps put your app in its place.

Worked example: `deploy/agent-taskboard.Dockerfile` (TaskBoard). Template: `deploy/agent-app.Dockerfile`.

1. **Add a Dockerfile to your app**, `rover-agent.Dockerfile` in your app's folder (any editor). It builds your app into the agent image. The base image's `roverqa-app-entrypoint` starts the app, waits until it answers, then starts the agent:

   ```dockerfile
   FROM roverqa/agent
   COPY --chown=app:app . /opt/app
   RUN cd /opt/app && npm ci && npm run build
   ENV ROVERQA_APP_URL=http://localhost:<APP_PORT> \
       ROVERQA_APP_START="cd /opt/app && exec npm start" \
       ROVERQA_APP_READY_URL=http://localhost:<APP_PORT><READY_PATH>
   ENTRYPOINT ["roverqa-app-entrypoint"]
   CMD ["run"]
   ```
   - `<APP_PORT>`: the port your app listens on. Listening on `127.0.0.1` is enough: only the agent in the same container opens it.
   - `<READY_PATH>`: a path that answers once the app is up, e.g. `/health`. Any status below 500 counts.
   - The `RUN` and `ROVERQA_APP_START` lines are for a Node app: use your app's own build and start commands.
   - Don't add a `USER` line. The app runs as its own user, `app`, away from the agent's tokens ([how](app-modes.md#how-the-app-and-the-agent-are-kept-apart)).

   | Variable | Default | Meaning |
   |---|---|---|
   | `ROVERQA_APP_START` | none: start nothing | Shell command that runs the app in the foreground |
   | `ROVERQA_APP_READY_URL` | `ROVERQA_APP_URL` | URL to wait for before the agent starts |
   | `ROVERQA_APP_READY_TIMEOUT_S` | `120` | Seconds to wait. The container exits with code 3 and the app's last 50 log lines if the app doesn't answer. Keep it under 180: control fails a job whose agent hasn't connected within 3 minutes |
   | `ROVERQA_APP_LOG` | `/tmp/roverqa-app.log` | Where the app's output goes |

2. **Point the stack at your app** with an override file, `deploy/my-app-inside.yml` (any editor):

   ```yaml
   services:
     agent-image:
       build:
         context: <APP_DIR>
         dockerfile: rover-agent.Dockerfile
       image: my-app-agent:dev
     bootstrap:
       environment:
         ROVERQA_HOST_AGENT_IMAGE: my-app-agent:dev
         ROVERQA_APP_URL: http://localhost:<APP_PORT>
         ROVERQA_APP_RESET_URL: http://localhost:<APP_PORT>/<RESET_PATH>
         ROVERQA_PROJECT_NAME: <PROJECT_NAME>
         ROVERQA_CRED_EMAIL: <TEST_EMAIL>
         ROVERQA_CRED_PASSWORD: <TEST_PASSWORD>
   ```
   - `<APP_DIR>`: absolute path to your app's folder (the one with `rover-agent.Dockerfile`).
   - `<RESET_PATH>`: your app's reset route, e.g. `__reset`. The agent calls it on `localhost` before every session and every repro attempt.
   - `<PROJECT_NAME>`, `<TEST_EMAIL>`, `<TEST_PASSWORD>`: the project and a test account, as in [Set up the project](#set-up-the-project).

   `FROM roverqa/agent` resolves to `ROVERQA_AGENT_BASE` from `deploy/.env`: your agent image with the Claude CLI added ([how](quickstart.md#add-the-claude-cli-to-the-agent-image)). Unset, it is the stack's own agent base image, which has no Claude CLI.

3. **Start the stack** (bash, in the repo, with `deploy/.env` filled in as in the [quickstart](quickstart.md)):

   ```bash
   docker compose -f deploy/app-inside-agent.yml -f deploy/my-app-inside.yml up -d --build
   ```

   The host supervisor starts up to `ROVERQA_MAX_AGENTS` agent containers at once (default 3), one per job. More machines: [agent hosts](agent-hosts.md#add-another-machine-in-one-command).

4. Continue with [Set up the project](#set-up-the-project). Bootstrap has already set **Ready when this URL answers** to `http://localhost:<APP_PORT>` and the reset URL.

## Set up the project

Same for all three modes, except the reset URL in step 2.

1. **Switch to the project** with the project picker at the top of the dashboard sidebar.

2. **Set the reset URL** under **Settings → Target app → Reset URL**, then **Save**. The agent calls it with `POST` (then `GET` if that answers 405) before every session and every repro attempt. If it fails, the session doesn't start.

   | Mode | Reset URL |
   |---|---|
   | App at a URL | `<APP_URL>/<RESET_PATH>` |
   | App next to Rover | `http://myapp:<APP_PORT>/<RESET_PATH>` |
   | App inside the agent | `http://localhost:<APP_PORT>/<RESET_PATH>`. Each job also starts in a fresh container. |

   - `<RESET_PATH>`: your app's reset route. The TaskBoard sample uses `__reset` (with `RESET_ENABLED=1`).

   When `ROVERQA_APP_RESET_URL` is set, bootstrap sets it on every `up`. Without it, the value you save here stays.

3. **Describe the app in the dashboard**, under **Settings → Target app** (or the setup wizard's **Target app** step, which opens with the current project's values):

   | Field | Set it to |
   |---|---|
   | Ready when this URL answers | The app URL as the agents reach it. Agents on [hosts](agent-hosts.md) get this as their app URL. Bootstrap sets it from `ROVERQA_APP_URL` on every `up`. |
   | Frozen app clock, Data seed | What your app pins (shown in issues; flaky findings drop when the app is deterministic) |
   | Known limits | By-design limits in plain words, one per line, e.g. "Exports are disabled in the demo build". Matching suspects are never filed |

4. **Give Rover several app instances** to run more than one agent at a time: [next section](#give-rover-several-app-instances). With one app, jobs run one at a time.

5. **Pick personas.** New projects get a preset cast of ten, from a tech novice to a saboteur. Edit or add them under **Personas** ([personas.md](personas.md)).

6. **Start a run:** press **Launch** in the sidebar (or `L`). Leave the text empty to explore, tick the personas and their counts, then **Launch**.

## Give Rover several app instances

Each running job gets its own app instance: a copy of the app with its own URL, reset and data. Jobs wait while no instance is free, so the number of instances is the number of jobs that run at once ([why](app-modes.md#one-app-per-agent)).

| Mode | Several instances means |
|---|---|
| App at a URL | Several deployments of the app, each with its own data, e.g. `https://qa1.example.com` and `https://qa2.example.com` |
| App next to Rover | One app container per agent, plus one for verification |
| App inside the agent | Nothing to do: every agent has its own app |

1. **Run the copies.** For **App next to Rover**, add one service per agent and one for verification to `deploy/my-app.yml` (any editor):

   ```yaml
   services:
     myapp-2:
       image: <APP_IMAGE>
       restart: unless-stopped
     myapp-verify:
       image: <APP_IMAGE>
       restart: unless-stopped
   ```
   - `<APP_IMAGE>`: the same image as `myapp`. Each container must have its own data (its own database).

   For **App at a URL**, deploy the copies the way you deploy the app.

2. **List them** under **Settings → Target app → App instances**: **+ Add instance** per copy, with its URL, its reset URL and what it's used for. Give the verification copy **Verification**, the others **Discovery**. **Save**.

   Or set them with bootstrap, in the `bootstrap` service of `deploy/my-app.yml`:

   ```yaml
       environment:
         ROVERQA_APP_INSTANCES: >-
           [{"id":"app-1","url":"http://myapp:<APP_PORT>","reset_url":"http://myapp:<APP_PORT>/<RESET_PATH>","serves":"discovery"},
           {"id":"app-2","url":"http://myapp-2:<APP_PORT>","reset_url":"http://myapp-2:<APP_PORT>/<RESET_PATH>","serves":"discovery"},
           {"id":"app-verify","url":"http://myapp-verify:<APP_PORT>","reset_url":"http://myapp-verify:<APP_PORT>/<RESET_PATH>","serves":"verification"}]
   ```
   - The list must include `ROVERQA_APP_URL`, or bootstrap ignores it.

   > [!NOTE]
   > Bootstrap runs on every `up`, but it only changes what its variables set. A list from `ROVERQA_APP_INSTANCES` replaces the dashboard's list on every `up`. Without one, the instances you save in the dashboard stay, and so do the app mode (unless `ROVERQA_APP_MODE` is set), the start command and the reset command.

3. **Add agents.** One agent per discovery instance: copy the `agent-2` service from `deploy/two-agents.yml`, or add [agent hosts](agent-hosts.md).

4. **Test each instance:** in **App instances**, press **Test** on each row. Control resets it and loads its URL. `ok` means both answered; `warn` "not reachable from control" is fine when only the agents reach the app.

> [!WARNING]
> Never list one app twice under two names, and never point two instances at apps that share a database. Agents would see each other's changes, and repros would fail for reasons that aren't bugs.

## Check it works

When control runs in the compose stack (bash, in the repo). App at a URL and App next to Rover:

```bash
docker compose -f deploy/docker-compose.yml -f deploy/my-app.yml logs bootstrap | grep -E "project|credential|app"
```

App inside the agent: the same with `-f deploy/app-inside-agent.yml -f deploy/my-app-inside.yml`.

You should see `created project prj_… (<PROJECT_NAME>)` and one `credential {{cred:…}} set` line per test credential. The app line depends on the mode:

| Mode | App line |
|---|---|
| App at a URL | `app instances: …` once the project has instances, else `one app at …: one job at a time` |
| App next to Rover | The same |
| App inside the agent | `app inside the agent at http://localhost:<APP_PORT>: every job gets its own fresh copy` |

With `deploy/my-app.yml`, the log also has `warning: ROVERQA_APP_INSTANCES doesn't list ROVERQA_APP_URL …; ignoring it` on every `up` until you set your own `ROVERQA_APP_INSTANCES`. That's the sample's list, and it's fine.

In the dashboard, **Settings → Health** shows one **Target app** row per app, `ok` with "checked by host <HOST_NAME>, N s ago". Right after `up`, before a host has checked it, the row is `unknown` with "no host checked it yet". For **App inside the agent**, a host checks it once a warm or job container of the app runs.

## Troubleshooting

| Mode | Problem | Fix |
|---|---|---|
| All | Agents still test TaskBoard | The `agent` service didn't get the override. Pass both `-f` files on every compose command. |
| All | Many `flaky` or `not_reproduced` findings | The app doesn't start from the same state. Set a reset URL, and pin the clock and data seed. |
| All | Job fails: `app reset failed (…); the session did not start` | The reset URL or command failed or didn't answer in 2 minutes. Press **Test** on the instance under **Settings → Target app**, and call the reset URL from inside an agent container. |
| All | Jobs stay queued; **App instances** shows "waiting for a free instance" | Every instance is in use. Add instances, or wait. With one app URL, jobs run one at a time. |
| All | Repro jobs wait while discovery runs | Every instance that serves verification is held by a discovery job. Give one instance **Verification** so it stays free for repro jobs. (**Save** refuses a list with no instance for verification: `no app instance serves verification (repro) jobs`.) |
| All | Save fails: `app instances "…" and "…" are the same app` | Two instances have the same scheme, host and port. Give each its own app. |
| All | Every repro attempt is `inconclusive` ("replay broke at step N") | The reset didn't work: call `<RESET_URL>` from inside an agent container and check the app is back to its seed. |
| All | Agent types `{{cred:email}}` literally | The credential doesn't exist in this project. Check `GET /api/v1/projects/<PROJECT_ID>/credentials`. |
| All | The same by-design behaviour keeps coming back | Add it to **Known limits**, or label the issue `rover:intended` ([findings.md](findings.md)). |
| App at a URL | Reachability check prints `fetch failed` | Inside a container, `localhost` is the container. Use `host.docker.internal` with the `extra_hosts` line, make the app listen on `0.0.0.0`, and allow its port in the machine's firewall. |
| App at a URL | Health: target `not reachable from <HOST_NAME> (…)` | That host can't reach the app from its agent network. Run `curl -i <APP_URL>` on that host from a container on the agent network ([app health](reference/hosts.md#app-health)). |
| App next to Rover | `ENOTFOUND myapp` | The service isn't in the stack. Pass both `-f` files, and check `docker compose … ps myapp`. |
| App inside the agent | Jobs on the host fail with `agent container exited with code 3` | The app exited or didn't answer in time, so the agent didn't start. Control's log has the container's last lines (`agent container output`). On the host, `docker run --rm -e ROVERQA_AGENT_TOKEN=doctor-only -e ROVERQA_DOCTOR_PER_JOB=1 <AGENT_IMAGE> doctor` prints `roverqa-app: the app did not answer on …` (or `exited before it answered`) and the app's last log lines. Raise `ROVERQA_APP_READY_TIMEOUT_S` for a slow start. |
| App inside the agent | Every job tests TaskBoard, not your app | The override isn't applied. Pass both `-f` files on every compose command, then check **Settings → Agents & hosts**: the host's agent image is `my-app-agent:dev`. |
| App inside the agent | Log: `roverqa-app: WARNING: started as uid …, not root` | Your Dockerfile has a `USER` line, so the app can read the agent's tokens. Remove it and rebuild. |
| App inside the agent | Exits with `ROVERQA_APP_USER=… must be an existing user other than root and node` | Unset `ROVERQA_APP_USER` to use `app`, or create that user in your Dockerfile. |
| App inside the agent | The app can't write to its folder: `EACCES` | Files belong to `node` from an older Dockerfile. Use `COPY --chown=app:app`, and rebuild on the current `roverqa/agent`. |
| App inside the agent | Host **degraded**: "no agent image is set" | Set the host's agent image ([agent-hosts.md](agent-hosts.md#set-the-agent-image)). |

More: [troubleshooting.md](troubleshooting.md).
