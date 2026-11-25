---
reviewed: 2026-11-25
---

# Add your own app

Point Rover at your own web app instead of the TaskBoard sample: where the app runs, how it resets, which test accounts Rover types, and who the agents pretend to be. For anyone who finished the [quickstart](quickstart.md).

Deeper: [reference/findings.md](reference/findings.md) (why the reset and pinning matter for repro) and [reference/exploration.md](reference/exploration.md).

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

## Before you start

| Your app needs | Why |
|---|---|
| To run in a container (or at a URL the agent containers reach) | Every agent needs its own reachable app |
| To start from fixed demo data | Same steps must give the same screens, or bugs can't be reproduced |
| A reset: a fresh container per job, or a reset URL | Repro attempts start from the seed |
| Test accounts only | Typed credentials and screenshots can end up in public issues |

> [!WARNING]
> Never give Rover real accounts or real customer data. Evidence goes into GitHub issues.

## Steps

1. **Run the app next to the compose stack.** Create `deploy/my-app.yml` (any editor):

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
   - `<PROJECT_NAME>`: the project name in the dashboard, e.g. `My app`. A new name creates a new project with the five default personas.
   - `<APP_PORT>`: the port the app listens on inside its container.
   - `<TEST_EMAIL>`, `<TEST_PASSWORD>`: a **test** account. Each `ROVERQA_CRED_<NAME>` becomes the credential `{{cred:<name>}}`.

2. **Start it** (bash, in the repo):

   ```bash
   docker compose -f deploy/docker-compose.yml -f deploy/my-app.yml up -d --build
   ```

   Switch to the new project with the project picker at the top of the dashboard sidebar.

3. **Set the reset hook** (bash). Control calls it with `POST` (then `GET` if that answers 405) before every repro attempt:

   ```bash
   curl -s -X PATCH "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>" -H "authorization: Bearer <API_TOKEN>" -H 'content-type: application/json' -d '{"target": {"reset_url": "<RESET_URL>"}}' | jq .target
   ```
   - `<CONTROL_URL>`, `<API_TOKEN>`: see [Get an API token](settings.md#get-an-api-token).
   - `<PROJECT_ID>`: the project id (`prj_…`), from `GET /api/v1/projects`.
   - `<RESET_URL>`: an endpoint that puts the app back to its seed, as the agent reaches it, e.g. `http://myapp:<APP_PORT>/__reset`. Skip this step if every repro job gets a fresh app anyway.

4. **Describe the app in the dashboard**, under **Settings → Target app**:

   | Field | Set it to |
   |---|---|
   | Ready when this URL answers | The URL above. Agents on [hosts](agent-hosts.md) get this as their app URL |
   | Frozen app clock, Data seed | What your app pins (shown in issues; flaky findings drop when the app is deterministic) |
   | Known limits | By-design limits in plain words, one per line, e.g. "Exports are disabled in the demo build". Matching suspects are never filed |

5. **Pick personas.** Five defaults are seeded: curious first-time user, impatient power user, keyboard-only user, chaos monkey, careful admin. Edit or add them under **Personas** ([personas.md](personas.md)).

6. **Start a run:** **Runs → New run** opens the fleet on the **Personas** page. Add a row per persona (mode, count, length), then **Start run**.

## Run the app inside the agent container

For [agent hosts](agent-hosts.md), each job gets a fresh agent container. Put the app in it, and every job starts from a clean app without a reset hook. Build a second stage on the agent image (example for a Node app):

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

Then set **Ready when this URL answers** to `http://localhost:<APP_PORT>` and use this image as the host's agent image. `deploy/agent-app.Dockerfile` is the compose stack's (empty) version of this stage.

## Check it works

```bash
docker compose -f deploy/docker-compose.yml -f deploy/my-app.yml logs bootstrap | grep -E "project|credential"
```

You should see `created project prj_… (<PROJECT_NAME>)` and one `credential {{cred:…}} set` line per test credential. In the dashboard, **Settings → Health** shows the target row `ok` (or `warn` "not reachable from control" when only agents can reach the app: that's fine).

## Troubleshooting

| Problem | Fix |
|---|---|
| Agents still test TaskBoard | The `agent` service didn't get the override. Pass both `-f` files on every compose command. |
| Health: target `not reachable from control` | Expected when only the agent network reaches the app. Agents check it at job start. |
| Many `flaky` or `not_reproduced` findings | The app doesn't start from the same state. Add a reset URL, and pin the clock and data seed. |
| Every repro attempt is `path_failed` | The reset didn't work: call `<RESET_URL>` by hand and check the app is back to its seed. |
| Agent types `{{cred:email}}` literally | The credential doesn't exist in this project. Check `GET /api/v1/projects/<PROJECT_ID>/credentials`. |
| The same by-design behaviour keeps coming back | Add it to **Known limits**, or label the issue `rover:intended` ([findings.md](findings.md)). |

More: [troubleshooting.md](troubleshooting.md).
