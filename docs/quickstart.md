---
reviewed: 2026-12-01
---

# Quickstart: Rover QA with Docker Compose

From `git clone` to an agent exploring the sample app (TaskBoard) and the first live step in the dashboard. For anyone trying Rover QA on one machine: Linux, a Mac or a Windows PC.

Deeper: [reference/architecture.md](reference/architecture.md) (what each part does and how they talk).

This quickstart uses **App next to Rover**: TaskBoard runs as a container in the compose stack. The other modes, **App at a URL** and **App inside the agent**, are in [app modes](app-modes.md).

> [!TIP]
> **Recommended for parallel agents:** the App inside the agent stack. Same `deploy/.env`, one other compose file, and every job gets its own fresh TaskBoard. To start there, do steps 1–5, then go to [a fresh app for every job](#recommended-a-fresh-app-for-every-job) instead of step 6.
>
> On macOS or Windows (Docker Desktop)? Read [macOS and Windows](#macos-and-windows) first.

```mermaid
flowchart LR
  subgraph compose["docker compose (one machine)"]
    Control["control + dashboard<br/>:8640"]
    Boot["bootstrap<br/>(runs once)"]
    Agent["agent<br/>Chromium + the claude CLI you add"]
    App["TaskBoard sample app<br/>:8080"]
  end
  Vision["Vision model<br/>(self-hosted or OpenRouter)"]
  Boot -- "API: project, personas, agent token" --> Control
  Agent -- "WebSocket: steps, screens" --> Control
  Agent -- "clicks and screenshots" --> App
  Agent -- "one screenshot per call" --> Vision
  Agent -- "text only" --> Claude["Claude (your subscription)"]
```

## Before you start

| You need | Check with |
|---|---|
| Linux with Docker Engine and the Compose plugin (v2.17 or newer), or Docker Desktop on macOS or Windows ([set it up first](#macos-and-windows)) | `docker compose version` |
| ~6 GB free disk (images ~2.5 GB, embedder model ~0.5 GB) | `df -h` |
| A vision endpoint: self-hosted, OpenRouter or another OpenAI-compatible one ([pick one](vision-model-setup.md)) | `curl <VISION_BASE_URL>/models` |
| A Claude subscription and the `claude` CLI on any machine, to create a token | `claude --version` |

## Steps

1. Clone the repo (bash):

   ```bash
   git clone https://github.com/mtopcu1/roverqa.git && cd roverqa
   ```

2. Create a Claude token for the agent (bash, on any machine where you use `claude`):

   ```bash
   claude setup-token
   ```

   Copy the printed token. Rover never logs in for you. The token is stored encrypted in control (**Settings → Secrets**) and handed to an agent only for the length of a job. It never goes into `deploy/.env` or an agent's environment.

3. Create your settings file (bash, in the repo):

   ```bash
   cp deploy/.env.example deploy/.env
   ```

4. Fill in `deploy/.env` (any editor):

   ```bash
   ROVERQA_ADMIN_PASSWORD=<ADMIN_PASSWORD>
   ROVERQA_ENCRYPTION_KEY=<ENCRYPTION_KEY>
   ROVER_VISION_BASE_URL=<VISION_BASE_URL>
   ROVER_VISION_MODEL=<VISION_MODEL>
   ROVERQA_VISION_API_KEY=<VISION_KEY>
   ROVERQA_START_RUN_MINUTES=15
   ```

   These lines are already in the file: change their values in place, don't add second copies.

   - `<ADMIN_PASSWORD>`: the dashboard login, at least 12 characters (e.g. `openssl rand -base64 24`). Control applies it at every start, so to change it later, edit it here and run `up -d` again ([change the admin password](settings.md#change-the-admin-password)).
   - `<ENCRYPTION_KEY>`: any long random string, e.g. from `openssl rand -hex 32`. Keep it.
   - `<VISION_BASE_URL>`: the endpoint, ending in `/v1`. Self-hosted: `http://<GPU_HOST>:8000/v1`, with `<GPU_HOST>` as **the containers see it** (not `localhost`). A server on this same machine: `172.17.0.1` on Linux (it must listen on all interfaces, not only `127.0.0.1`), `host.docker.internal` on Docker Desktop. OpenRouter: `https://openrouter.ai/api/v1`.
   - `<VISION_MODEL>`: the model exactly as `/models` lists it, e.g. `Qwen/Qwen3-VL-8B-Instruct-FP8` (vLLM) or `qwen/qwen3-vl-8b-instruct` (OpenRouter).
   - `<VISION_KEY>`: the endpoint's key; `none` for a self-hosted server. Bootstrap stores it in **Settings → Secrets**.
   - `ROVERQA_START_RUN_MINUTES`: starts a 15-minute discovery run right away. Use `0` to start runs from the dashboard.

   Check it works (bash, in the repo): this prints the names of the required settings that have a value, never the values.

   ```bash
   grep -oE '^(ROVERQA_ADMIN_PASSWORD|ROVERQA_ENCRYPTION_KEY|ROVER_VISION_BASE_URL|ROVER_VISION_MODEL)=.' deploy/.env | cut -d= -f1
   ```

   You should see all four names, once each.

5. Add the Claude CLI to the agent image: follow [Add the Claude CLI to the agent image](#add-the-claude-cli-to-the-agent-image), then come back here. The Rover agent image does not include it, and without it every job fails at once.

6. Build and start everything, handing the Claude token to bootstrap once (bash, in the repo). `read -s` keeps the token out of your shell history and off the screen; paste it when asked:

   ```bash
   read -rsp 'Claude token: ' CLAUDE_CODE_OAUTH_TOKEN && export CLAUDE_CODE_OAUTH_TOKEN && docker compose -f deploy/docker-compose.yml up -d --build
   ```

   > [!NOTE]
   > **What is bootstrap?** A one-shot helper in the compose stack. It runs after control is healthy, on every `docker compose up`, and then exits. Through control's API it stores your keys as secrets and sets the vision endpoint. It creates the project (control seeds the ten preset personas), the test credentials and the agent's token. With `ROVERQA_START_RUN_MINUTES` set, it also starts a first run. Running it again updates what exists instead of creating duplicates. Everything it does can also be done in the dashboard.

   Bootstrap saves it as the secret `CLAUDE_CODE_OAUTH_TOKEN` in control. Later starts don't need it: run `docker compose -f deploy/docker-compose.yml up -d`. The first build takes a few minutes. Later starts take seconds.

   > [!TIP]
   > You can also skip the token here and add it in the dashboard (**Settings → Secrets → + Add secret**, name `CLAUDE_CODE_OAUTH_TOKEN`). Bootstrap doesn't start the run from `ROVERQA_START_RUN_MINUTES` until the secret exists. Once it's saved, start a run with **Launch** ([start a run](#start-a-run)).

7. Open the dashboard at `http://localhost:8640` and sign in with `<ADMIN_PASSWORD>`. Go to **Live feed**.

   <a href="images/demo-agent.mp4"><img src="images/demo-agent.gif" width="800" alt="Clip: one agent watched live in the Live feed, the Action and After views, an older step, then Follow live"></a>

   Without a Claude token, everything up to here works: sign-in, the setup wizard, projects and **Settings → Agents & hosts**. A run needs the token: its job fails with `Claude token missing or invalid`, and the **Claude token** row in **Settings → Health** warns.

> [!WARNING]
> Never put the Claude token in `deploy/.env`, a compose file or an image. It belongs in **Settings → Secrets** only. `deploy/.env` still holds the admin password and encryption key: it is git-ignored, so never commit it.

## Check it works

```bash
docker compose -f deploy/docker-compose.yml ps -a && docker compose -f deploy/docker-compose.yml logs bootstrap agent | tail -n 20
```

You should see `control`, `taskboard`, `taskboard-verify` and `agent` as `healthy`, `bootstrap` exited with code 0, and in the logs:

```text
bootstrap-1  | [bootstrap] created project prj_… (TaskBoard sample) with personas: per_grandpa, per_toddler, per_teen, per_parent, per_power, per_admin, per_keyboard, per_intl, per_saboteur, per_owner
bootstrap-1  | [bootstrap] app instances: taskboard (discovery), taskboard-verify (verification)
bootstrap-1  | [bootstrap] secret CLAUDE_CODE_OAUTH_TOKEN stored (Settings → Secrets)
bootstrap-1  | [bootstrap] started discovery run run_… for 15 min
agent-1      | {"t":"…","level":"info","component":"agent","msg":"connected to control as agt_… (0 buffered frames resent)"}
agent-1      | {"t":"…","level":"info","component":"agent","msg":"job job_… (discovery) started"}
```

The first step shows up in **Live feed** about 40 seconds after `up` once the images are built.

## Add the Claude CLI to the agent image

The Rover agent image does not include the Claude CLI (`claude`) that runs the brain. You add it in your own image, built `FROM` the Rover agent image, and point the stack at that image. You install and use the CLI under Anthropic's own terms, with your own account.

Without it, every job fails at once with `Claude CLI not found on this agent`, and **Settings → Health → Agents** shows the same reason.

1. **Build the Rover agent image** (bash, in the repo):

   ```bash
   docker build -f deploy/agent.Dockerfile -t roverqa/agent .
   ```

2. **Write the Dockerfile for your image**: create `../roverqa-agent-claude/Dockerfile`, next to the repo and not in it (any editor):

   ```dockerfile
   FROM roverqa/agent
   RUN npm install -g @anthropic-ai/claude-code@2.1.332
   ```

   Use an exact version, so every build installs the same CLI. `npm view @anthropic-ai/claude-code version` shows the latest one; change the number when you want to update.

3. **Build your image** (bash, in the repo):

   ```bash
   docker build -t roverqa-agent-claude ../roverqa-agent-claude
   ```

4. **Point the stack at your image.** Add this line to `deploy/.env` (any editor). Both compose stacks then build their agent image on top of yours:

   ```bash
   ROVERQA_AGENT_BASE=docker-image://roverqa-agent-claude
   ```

   Agent hosts on other machines need the same image there ([agent hosts](agent-hosts.md#set-the-agent-image)).

Check it works (bash):

```bash
docker run --rm --entrypoint claude roverqa-agent-claude --version
```

You should see a version line that ends in `(Claude Code)`. Once the stack runs, the same command works inside the agent container: `docker compose -f deploy/docker-compose.yml exec agent claude --version`.

## Start a run

Press **Launch** in the sidebar (or `L` anywhere outside a text field). A side sheet opens:

| Part | What you set |
|---|---|
| **What** | Leave the text empty to explore (pick how long), or write one sentence for a mission. Paste a changelog to get one mission per change; you can edit that list |
| **Who** | Tick personas and how many agents of each. The sheet remembers your last choice. **+ Add line** adds another persona doing something else in the same run |
| **Where** | Each agent host with its free slots ([slot squares](agent-hosts.md#slots-in-the-launch-sheet)). Agents that don't fit wait in the queue |
| **More options** | Build label, filing confirmed bugs to GitHub, keeping a slot free for verification ([reserved slots](agent-hosts.md#reserved-slots)) |

<a href="images/demo-launch.mp4"><img src="images/demo-launch.gif" width="800" alt="Clip: Launch, a mission typed in, a second persona ticked, the hosts and their slots, then the new run on Runs"></a>

Then **Launch** (or `Ctrl+Enter`, `⌘+Enter` on a Mac). The run shows up in **Runs**. To repeat a run, press **Launch again** on its row: the sheet opens with the same what and who.

## How long it takes

Measured on a 4-core VPS with 15 GB RAM:

| Phase | Time |
|---|---|
| First `up --build` (no Docker cache) | 4 min 20 s |
| `up` with built images → first live step | 40 s |
| From `git clone` to the first live step | about 5 min |
| First start on a fresh volume | control downloads the embedder (~470 MB) in the background right after start |

## What runs

| Service | Image | Port | Role |
|---|---|---|---|
| `control` | `roverqa/control` (`deploy/control.Dockerfile`) | 8640 | API, agent WebSocket, map, dashboard |
| `taskboard` | `roverqa/taskboard-sample` | 8080 | The sample app the agent explores, reset before every session |
| `taskboard-verify` | `roverqa/taskboard-sample` | none | A second TaskBoard for verification (repro) jobs, so a repro never resets the app the agent is exploring |
| `bootstrap` | `roverqa/control` | none | Runs once per `up`: vision key and Claude token into **Settings → Secrets**, vision endpoint, project (control seeds the ten preset personas), test credentials, agent token |
| `agent` | `roverqa/agent-sample` = `roverqa/agent` (or your image from `ROVERQA_AGENT_BASE`) + your stage 2 | none | Chromium + Midscene, and the `claude` CLI from your image ([add it](#add-the-claude-cli-to-the-agent-image)) |

Each TaskBoard is an app instance with its own reset URL (`POST /__reset`): one job per instance at a time ([one app per agent](app-modes.md#one-app-per-agent)). For two agents, each with its own TaskBoard (bash, in the repo):

```bash
docker compose -f deploy/docker-compose.yml -f deploy/two-agents.yml up -d
```

**Settings → Target app → App instances** then lists `taskboard`, `taskboard-2` and `taskboard-verify`.

Next: [pick an app mode](app-modes.md) and [add your own app](add-your-app.md), [connect GitHub for issues](findings.md), or [add agent hosts](agent-hosts.md).

## Recommended: a fresh app for every job

The App inside the agent stack runs control and a host supervisor, with no fixed agents. For each job, the supervisor starts an agent container with its own TaskBoard inside, and removes it when the job ends. Several jobs run at once, verification jobs included.

```mermaid
flowchart LR
  Control["control + dashboard<br/>(queue)"] -- "place job" --> Sup["host supervisor"]
  Sup -- "start / remove" --> J1["job 1: agent + TaskBoard"]
  Sup -- "start / remove" --> J2["job 2: agent + TaskBoard"]
  Sup -- "start / remove" --> J3["job 3: agent + TaskBoard"]
```

1. **Stop the quickstart stack** if you started it in step 6 (bash, in the repo). Both stacks use port 8640. Skip this if you came here after step 5:

   ```bash
   docker compose -f deploy/docker-compose.yml down
   ```

2. **Set the number of agents** (optional) in `deploy/.env`:

   ```bash
   ROVERQA_MAX_AGENTS=<MAX_AGENTS>
   ```
   - `<MAX_AGENTS>`: agent containers at once on this machine. Default `3`. Each runs its own Chromium and app: fit it to the machine's CPU and RAM.

3. **Start it** (bash, in the repo), with the Claude token as in step 6 above:

   ```bash
   read -rsp 'Claude token: ' CLAUDE_CODE_OAUTH_TOKEN && export CLAUDE_CODE_OAUTH_TOKEN && docker compose -f deploy/app-inside-agent.yml up -d --build
   ```

Check it works (bash, in the repo):

```bash
docker compose -f deploy/app-inside-agent.yml logs bootstrap host | grep -E "app inside|joined control" ; docker ps --filter label=io.roverqa.kind=agent
```

You should see `app inside the agent at http://localhost:8080: every job gets its own fresh copy`, `joined control`, and one container per running job. No run, no containers: the list stays empty until a run starts (and without a Claude token, bootstrap starts none). For the first minute, until the host joins, **Settings → Health → Agents** may warn. **Settings → Agents & hosts** shows the host `local` with its slots in use and the running containers, live. Change its max agents there at any time: running jobs are never stopped.

More machines: [add another machine in one command](agent-hosts.md#add-another-machine-in-one-command). Your own app this way: [add-your-app.md](add-your-app.md#app-inside-the-agent).

## macOS and Windows

Docker Desktop runs the same stacks as Linux. Macs with Apple Silicon build and run the same arm64 Linux images as an arm64 Linux machine. CI checks the arm64 images and every macOS and PowerShell command below on each change to `deploy/` (`platform-smoke`). A first check on a real machine takes 10 minutes: [platform checks](reference/platform-checks.md).

### Set up Docker first

| Setting | macOS | Windows |
|---|---|---|
| Docker Desktop | 4.18 or newer: `docker compose version` must show v2.17 or newer | Same |
| Engine | The default | **Settings → General → Use the WSL 2 based engine**: on (the default). Windows containers mode doesn't run Rover |
| Memory | **Settings → Resources → Memory**: 8 GB or more | WSL 2 takes up to half the PC's RAM. To change it, set `memory=8GB` under `[wsl2]` in `%UserProfile%\.wslconfig`, then `wsl --shutdown` |
| Disk | **Settings → Resources → Virtual disk limit**: about 6 GB free for Rover | Grows by itself |
| File sharing | Clone under your home folder: **Settings → Resources → File sharing** shares `/Users` by default. The stacks mount `deploy/bootstrap.mjs` from the clone | Nothing to set: with WSL 2 every drive is shared |
| Docker socket (App inside the agent) | Works as is: Docker Desktop answers `/var/run/docker.sock` mounts | Same |
| A server on this machine (vision model, your app) | `host.docker.internal`, built in | Same |
| Line endings | Nothing to do | Nothing to do: the repo's `.gitattributes` keeps every text file at LF whatever `core.autocrlf` says |

### Commands that differ

All other steps are the same on every system. The Docker commands work unchanged in zsh and in PowerShell.

| Step | macOS (zsh) | Windows (PowerShell 7.2 or newer) |
|---|---|---|
| 1: clone | Same as bash | `git clone https://github.com/mtopcu1/roverqa.git; Set-Location roverqa` |
| 3: copy settings | Same as bash | `Copy-Item deploy/.env.example deploy/.env` |
| 4: admin password | `openssl rand -base64 24` | `[Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(24))` |
| 4: encryption key | `openssl rand -hex 32` | `[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))` |
| 4: check it works | Same as bash | `Select-String -Path deploy/.env -Pattern '^(ROVERQA_ADMIN_PASSWORD\|ROVERQA_ENCRYPTION_KEY\|ROVER_VISION_BASE_URL\|ROVER_VISION_MODEL)=.' \| ForEach-Object { $_.Matches[0].Groups[1].Value }` |
| 6: start with the token | Below | Below |
| 7 and Upgrade: check control answers | `curl -s http://localhost:8640/api/v1/health` | `Invoke-RestMethod http://127.0.0.1:8640/api/v1/health` (shows `ok` `True` and the `version`). Use `127.0.0.1`, not `localhost`: [why](#troubleshooting-on-macos-and-windows) |
| Uninstall | Same as bash | Below |

Step 6 on macOS (zsh, the default shell: its `read` takes the prompt differently from bash):

```bash
read -rs 'CLAUDE_CODE_OAUTH_TOKEN?Claude token: ' && export CLAUDE_CODE_OAUTH_TOKEN && docker compose -f deploy/docker-compose.yml up -d --build
```

Step 6 on Windows (PowerShell, in the repo):

```powershell
$env:CLAUDE_CODE_OAUTH_TOKEN = Read-Host 'Claude token' -MaskInput; docker compose -f deploy/docker-compose.yml up -d --build; Remove-Item Env:CLAUDE_CODE_OAUTH_TOKEN
```

For the App inside the agent stack, use `deploy/app-inside-agent.yml` in the same commands. Its check uses `grep`; in PowerShell, use `Select-String` instead:

```powershell
docker compose -f deploy/app-inside-agent.yml logs bootstrap host | Select-String 'app inside|joined control'; docker ps --filter label=io.roverqa.kind=agent
```

### Uninstall on Windows

Stop everything and delete the data, the images and the repo (PowerShell, in the repo). Same as [Uninstall](#uninstall): agent containers first, then the stack, then the folder:

```powershell
docker ps -aq --filter label=io.roverqa.kind=agent | ForEach-Object { docker rm -f $_ }; docker compose -f deploy/app-inside-agent.yml down -v --rmi all && Set-Location .. && Remove-Item -Recurse -Force roverqa
```

Use the compose file you started with. Check it works: `docker ps -a --filter label=io.roverqa.kind=agent` lists nothing.

### Troubleshooting on macOS and Windows

| Error | Fix |
|---|---|
| Agent containers stop with exit code `137` | Docker Desktop ran out of memory. Raise it ([set up Docker](#set-up-docker-first)) or lower `ROVERQA_MAX_AGENTS`. |
| `/usr/bin/env: 'node\r': No such file or directory` (the agent restarts over and over, or `agent-image` exits `127`), `exec /usr/local/bin/roverqa-agent-entrypoint: no such file or directory`, or `$'\r': command not found` | The clone has Windows line endings (a clone made before the repo's `.gitattributes` made every text file LF). In the repo: `git pull`, then `git rm -rq --cached . ; git reset --hard` (this drops your changes to tracked files; `deploy/.env` is ignored and stays), then build again with `up -d --build`. |
| `Cannot connect to the Docker daemon` or `open //./pipe/docker_engine` | Docker Desktop isn't running. Start it and wait until it says **Engine running**. |
| `mounts denied: … is not shared from the host` (macOS) | The clone is outside the shared folders. Move it under your home folder, or add its folder in **Settings → Resources → File sharing**. |
| `no matching manifest for linux/arm64` | An image you set has no arm64 build (Apple Silicon). Build it from this checkout with `up -d --build`, or use an image that has one. |
| `Read-Host : A parameter cannot be found that matches parameter name 'MaskInput'` | That's Windows PowerShell 5.1. Run the command in PowerShell 7 (`pwsh`). |
| `Invoke-WebRequest` or `Invoke-RestMethod` on `http://localhost:8640` times out, while the browser and `curl` work (Windows) | Windows resolves `localhost` to `::1` first, and the stacks listen on `127.0.0.1` only. PowerShell doesn't fall back to `127.0.0.1`: use `http://127.0.0.1:8640` (and `http://127.0.0.1:8080`) in PowerShell. |

## Upgrade

Pull and rebuild (bash, in the repo). Data stays in the volumes; best done between runs:

```bash
git pull && docker compose -f deploy/app-inside-agent.yml up -d --build
```

Use the compose file you started with. Check it works: `curl -s http://localhost:8640/api/v1/health` shows the new `version`.

## Uninstall

Stop everything and delete the data, the images and the repo (bash or zsh, in the repo; PowerShell: [uninstall on Windows](#uninstall-on-windows)). This deletes all runs, maps and secrets. Agent containers aren't part of the compose project, and a running job's agent keeps running when the supervisor stops, so the command removes them first:

```bash
docker ps -aq --filter label=io.roverqa.kind=agent | while read -r id; do docker rm -f "$id"; done; docker compose -f deploy/app-inside-agent.yml down -v --rmi all && cd .. && rm -rf roverqa
```

Use the compose file you started with. Check it works: `docker ps -a --filter label=io.roverqa.kind=agent` lists nothing. Base images (`node`, Playwright) and one unnamed volume can stay: `docker image prune -a` and `docker volume prune` remove unused ones, machine-wide.

## Troubleshooting

| Error | Fix |
|---|---|
| `required variable ROVERQA_ADMIN_PASSWORD is missing` | You skipped step 3/4: create `deploy/.env` from `deploy/.env.example`. |
| `bootstrap` exits 1 with `control rejected ROVERQA_ADMIN_PASSWORD` | The password was changed in the dashboard after control started. Run `docker compose -f deploy/docker-compose.yml up -d --force-recreate control`: control applies the `deploy/.env` value at start, then run `up -d` again. |
| Build fails with `self-signed certificate in certificate chain` or apt can't reach its mirrors | Your network re-signs or filters HTTPS (corporate proxy). Build on a network without it, or skip the heaviest build: in [Add the Claude CLI](#add-the-claude-cli-to-the-agent-image), skip step 1 and write `FROM ghcr.io/mtopcu1/roverqa/agent:<VERSION>` in step 2. |
| **Settings → Health**, embedder row: `ENOTFOUND huggingface.co` or `fetch failed` | Control downloads the embedder from `huggingface.co` on first start. Allow that host, then restart control. |
| `docker compose up` stops with `required variable ROVER_VISION_BASE_URL is missing a value` (or `ROVER_VISION_MODEL`) | Fill in both `ROVER_VISION_BASE_URL` and `ROVER_VISION_MODEL` in `deploy/.env`. |
| `bootstrap` exits 1 with `ROVER_VISION_API_KEY_REF must be env:NAME or secret:NAME` | That variable points at the key; it isn't the key. Leave it empty and put the key in `ROVERQA_VISION_API_KEY`. |
| Agent steps fail with `fetch failed (getaddrinfo ENOTFOUND <GPU_HOST>)` | The containers can't resolve that name (VPN or `.local` names often only work on the host). Use the IP, or add `extra_hosts: ["<GPU_HOST>:<IP>"]` to the `agent` service. |
| Vision calls fail with `401` | Wrong or missing key: set `ROVERQA_VISION_API_KEY` in `deploy/.env` and run step 6 again. |
| Job fails with `Claude CLI not found on this agent`, no steps; **Settings → Health → Agents** fails with the same reason | The agent image has no `claude`. [Add the Claude CLI to the agent image](#add-the-claude-cli-to-the-agent-image), then run `up -d --build` again. |
| `pull access denied` for `roverqa-agent-claude` during `up --build` | Your Docker builder can't see local images (a `docker-container` builder). Run `docker buildx use default`, then build again. |
| Job fails with `Claude token missing or invalid` (or Live feed: `claude exited with code 1`), no steps | The Claude token is missing or expired (the **Claude token** row in **Settings → Health** says which). Run `claude setup-token` again and replace the secret in **Settings → Secrets → CLAUDE_CODE_OAUTH_TOKEN**. The next job picks it up. |
| `bootstrap` logs `not starting a run: the brain has no Claude token yet` | Add the token in **Settings → Secrets**, then press **Launch** in the sidebar (or repeat step 6). |
| **Settings → Health**, `Vision · <NAME>` row: `context <N> < 24576` | Raise the server's context (vLLM `--max-model-len 32768`). Long planning prompts overflow otherwise. |
| `port is already allocated` | Set `ROVERQA_PORT=<FREE_PORT>` or `TASKBOARD_PORT=<FREE_PORT>` in `deploy/.env`. |
| The first step says "Unknown screen" | Control was still downloading the embedder (log line `embedder ready` not there yet). It is cached in the `control-data` volume afterwards. |
| Agent restarts with `no ROVERQA_AGENT_TOKEN and no token file` | `bootstrap` didn't finish. Check `docker compose -f deploy/docker-compose.yml logs bootstrap`. |
| Start over with empty data | `docker compose -f deploy/docker-compose.yml down -v` removes the volumes (map, steps, secrets, agent token). |
| App inside the agent stack: jobs stay queued, host `local` **offline** | `docker compose -f deploy/app-inside-agent.yml logs host`. After `down -v`, run `up -d` again: bootstrap writes a new join token. |

More: [troubleshooting.md](troubleshooting.md).

## Reference

| Variable in `deploy/.env` | Default | Meaning |
|---|---|---|
| `ROVERQA_VERSION` | `dev` | Image tag to pull (a release such as `0.1.0`). `dev` has no published image, so compose builds from the checkout |
| `ROVERQA_ADMIN_PASSWORD` | required | Dashboard login; bootstrap uses it for the API. Applied at every start: a new value replaces the password and signs every session out |
| `ROVERQA_ENCRYPTION_KEY` | required | Secret-store key: encrypts secrets and test credentials at rest |
| `ROVER_VISION_BASE_URL`, `ROVER_VISION_MODEL` | required | Vision endpoint (OpenAI-compatible) |
| `ROVERQA_VISION_API_KEY` | `none` | The vision key. Bootstrap stores it as the secret `ROVERQA_VISION_API_KEY` on every `up`; agents get it per job. `none` never replaces a key saved in the dashboard |
| `ROVER_VISION_API_KEY_REF` | empty = `secret:ROVERQA_VISION_API_KEY` | Where agents find the key; `env:<VAR>` only for agents that have it in their own env |
| `ROVER_VISION_FAMILY` | `qwen3-vl` | Midscene model family ([options](vision-model-setup.md#c-other-openai-compatible-endpoints)) |
| `ROVER_VISION_CONTEXT` | `32768` | The server's context length, if it differs |
| `ROVER_VISION_MAX_PARALLEL` | `2` | Jobs that use the vision endpoint at once; more wait in the queue (vLLM: its `--max-num-seqs`) |
| `ROVERQA_BRAIN_MODEL` | `sonnet` | `claude --model` value |
| `ROVERQA_START_RUN_MINUTES` | `0` | Start a discovery run of this length after bootstrap (needs the Claude token secret) |
| `ROVERQA_PROJECT_NAME` | `TaskBoard sample` | Project bootstrap creates or updates |
| `ROVERQA_CRED_EMAIL`, `ROVERQA_CRED_PASSWORD` | TaskBoard demo account | Test credentials, typed by the agent as `{{cred:email}}` / `{{cred:password}}` |
| `ROVERQA_PUBLIC_URL` | `http://localhost:<ROVERQA_PORT>` | Control's URL as users and hosts reach it (used in **+ Add host** commands). A supervisor container can't reach `localhost`: set it before adding hosts ([agent hosts](agent-hosts.md#before-you-start)) |
| `ROVERQA_IMAGE_PREFIX` | `ghcr.io/mtopcu1/roverqa` | Registry the `control`, `agent` and `host` images come from |
| `ROVERQA_HOST_IMAGE` | `<ROVERQA_IMAGE_PREFIX>/host:<ROVERQA_VERSION>` | Supervisor image in the **+ Add host** command ([pick it](agent-hosts.md#steps)) |
| `ROVERQA_SAMPLE_AGENT_IMAGE` | `roverqa/agent-taskboard:<ROVERQA_VERSION>` | App inside the agent stack: the per-job agent image with TaskBoard inside, always built from the checkout |
| `ROVERQA_AGENT_NAME` | `compose-agent-1` | The compose agent's name in the dashboard |
| `ROVERQA_AGENT_BASE` | the stack's own `agent-base` build | The image the stack's agent image builds on. Set it to your image with the Claude CLI ([add it](#add-the-claude-cli-to-the-agent-image)) or to a published release, `docker-image://ghcr.io/mtopcu1/roverqa/agent:<VERSION>` |
| `ROVERQA_PORT`, `TASKBOARD_PORT` | `8640`, `8080` | Host ports |
| `TASKBOARD_2_PORT` | `8081` | Host port of the second TaskBoard, with `-f deploy/two-agents.yml` |
| `ROVERQA_APP_INSTANCES` | the sample TaskBoards | App instances, one job each at a time ([several instances](add-your-app.md#give-rover-several-app-instances)). Applied on every `up` when it lists the app URL; otherwise the dashboard's instances stay |
| `ROVERQA_APP_MODE` | empty: the dashboard's mode stays (a new project starts as App next to Rover) | The [app mode](app-modes.md), applied on every `up` when set |
| `ROVERQA_MAX_AGENTS` | `3` | App inside the agent stack: agent containers at once on this machine. Applied when it changes; the dashboard's value wins otherwise |
| `ROVERQA_HOST_NAME` | `local` | App inside the agent stack: this machine's host name in the dashboard |
| `ROVERQA_BIND` | `127.0.0.1` | Address the published ports listen on. Other machines that join as hosts need a private-network IP here |
| `ROVERQA_BLOB_QUOTA_GB`, `ROVERQA_BLOB_MIN_FREE_GB` | `50`, `1` | Screenshot storage: the most control stores, and the free disk it keeps on the data volume. Past either, uploads get `507`, the agent retries, and Health → Control turns `fail` (`warn` from 90 % of the quota). `0` = no limit |

The Claude token is never a variable here: it lives in **Settings → Secrets** only.
