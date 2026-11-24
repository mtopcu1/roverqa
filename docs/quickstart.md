# Quickstart: Rover QA with Docker Compose

From `git clone` to an agent exploring the sample app (TaskBoard) and the first live step in the dashboard. For anyone trying Rover QA on one Linux machine.

```mermaid
flowchart LR
  subgraph compose["docker compose (one machine)"]
    Control["control + dashboard<br/>:8640"]
    Boot["bootstrap<br/>(runs once)"]
    Agent["agent<br/>Chromium + claude CLI"]
    App["TaskBoard sample app<br/>:8080"]
  end
  Vision["Vision model<br/>(your GPU host)"]
  Boot -- "API: project, personas, agent token" --> Control
  Agent -- "WebSocket: steps, screens" --> Control
  Agent -- "clicks and screenshots" --> App
  Agent -- "one screenshot per call" --> Vision
  Agent -- "text only" --> Claude["Claude (your subscription)"]
```

## Before you start

| You need | Check with |
|---|---|
| Linux with Docker Engine and the Compose plugin (v2.17 or newer) | `docker compose version` |
| ~6 GB free disk (images ~2.5 GB, embedder model ~0.5 GB) | `df -h` |
| An OpenAI-compatible vision endpoint with an **instruct** VL model, context ≥ 24k ([setup](vision-model-setup.md)) | `curl http://<GPU_HOST>:8000/v1/models` |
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
   ROVER_VISION_BASE_URL=http://<GPU_HOST>:8000/v1
   ROVER_VISION_MODEL=<VISION_MODEL>
   ROVERQA_START_RUN_MINUTES=15
   ```

   - `<ADMIN_PASSWORD>`: the dashboard login.
   - `<ENCRYPTION_KEY>`: any long random string, e.g. from `openssl rand -hex 32`. Keep it.
   - `<GPU_HOST>`: IP or name of the vision server **as the containers see it** (not `localhost`; see Troubleshooting).
   - `<VISION_MODEL>`: the model name exactly as `/v1/models` lists it, e.g. `Qwen/Qwen3-VL-8B-Instruct-FP8`.
   - `ROVERQA_START_RUN_MINUTES`: starts a 15-minute discovery run right away. Use `0` to start runs from the dashboard.

5. Build and start everything, handing the Claude token to bootstrap once (bash, in the repo). `read -s` keeps the token out of your shell history and off the screen; paste it when asked:

   ```bash
   read -rsp 'Claude token: ' CLAUDE_CODE_OAUTH_TOKEN && export CLAUDE_CODE_OAUTH_TOKEN && docker compose -f deploy/docker-compose.yml up -d --build
   ```

   Bootstrap saves it as the secret `CLAUDE_CODE_OAUTH_TOKEN` in control. Later starts don't need it: run `docker compose -f deploy/docker-compose.yml up -d`. The first build takes a few minutes. Later starts take seconds.

   > [!TIP]
   > You can also skip the token here and add it in the dashboard (**Settings → Secrets → Add**, name `CLAUDE_CODE_OAUTH_TOKEN`). Bootstrap doesn't start the run from `ROVERQA_START_RUN_MINUTES` until the secret exists. Once it's saved, start the run from **Runs**.

6. Open the dashboard at `http://localhost:8640` and sign in with `<ADMIN_PASSWORD>`. Go to **Live feed**.

> [!WARNING]
> Never put the Claude token in `deploy/.env`, a compose file or an image. It belongs in **Settings → Secrets** only. `deploy/.env` still holds the admin password and encryption key: it is git-ignored, so never commit it.

## Check it works

```bash
docker compose -f deploy/docker-compose.yml ps && docker compose -f deploy/docker-compose.yml logs bootstrap agent | tail -n 20
```

You should see `control`, `taskboard` and `agent` as `healthy`, `bootstrap` exited with code 0, and in the logs:

```text
bootstrap-1  | [bootstrap] created project prj_… (Sample app) with personas: per_curious0001, per_impatient01, per_keyboard001, per_chaosmonkey, per_carefuladmn
bootstrap-1  | [bootstrap] secret CLAUDE_CODE_OAUTH_TOKEN stored (Settings → Secrets)
bootstrap-1  | [bootstrap] started discovery run run_… for 15 min
agent-1      | [roverqa-agent …] connected to control as agt_…
agent-1      | [roverqa-agent …] job job_… (discovery) started
```

The first step shows up in **Live feed** about 40 seconds after `up` once the images are built.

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
| `taskboard` | `roverqa/taskboard-sample` | 8080 | The sample app under test, reset on every start |
| `bootstrap` | `roverqa/control` | none | Runs once: vision endpoint, project (control seeds the five default personas), credentials, Claude token secret, agent token |
| `agent` | `roverqa/agent-sample` = `roverqa/agent` + your stage 2 | none | Chromium + Midscene + `claude` CLI |

To test your own app, put it into the stage-2 file `deploy/agent-app.Dockerfile` (or run it as its own service) and point `ROVERQA_APP_URL` at it.

## Troubleshooting

| Error | Fix |
|---|---|
| `required variable ROVERQA_ADMIN_PASSWORD is missing` | You skipped step 3/4: create `deploy/.env` from `deploy/.env.example`. |
| `bootstrap` exits 1 with `set ROVER_VISION_BASE_URL` | Fill in both `ROVER_VISION_BASE_URL` and `ROVER_VISION_MODEL`. |
| Agent steps fail with `fetch failed` / `ENOTFOUND <GPU_HOST>` | The containers can't resolve that name (VPN or `.local` names often only work on the host). Use the IP, or add `extra_hosts: ["<GPU_HOST>:<IP>"]` to the `agent` service. |
| Live feed: `claude exited with code 1`, no steps | The Claude token is missing or expired (**Settings → Health → Brain** says which). Run `claude setup-token` again and replace the secret in **Settings → Secrets → CLAUDE_CODE_OAUTH_TOKEN**. The next job picks it up. |
| `bootstrap` logs `not starting a run: the brain has no Claude token yet` | Add the token in **Settings → Secrets**, then start the run from **Runs** (or repeat step 5). |
| Vision card in the sidebar is orange: `context … below the 24576 minimum` | Raise the server's context (vLLM `--max-model-len 32768`). Long planning prompts can overflow otherwise. |
| `port is already allocated` | Set `ROVERQA_PORT=<FREE_PORT>` or `TASKBOARD_PORT=<FREE_PORT>` in `deploy/.env`. |
| The first step says "Unknown screen" | Control was still downloading the embedder (log line `embedder ready` not there yet). It is cached in the `control-data` volume afterwards. |
| Agent restarts with `no ROVERQA_AGENT_TOKEN and no token file` | `bootstrap` didn't finish. Check `docker compose -f deploy/docker-compose.yml logs bootstrap`. |
| Start over with empty data | `docker compose -f deploy/docker-compose.yml down -v` removes the volumes (map, steps, token). |

## Reference

| Variable in `deploy/.env` | Default | Meaning |
|---|---|---|
| `ROVERQA_ADMIN_PASSWORD` | required | Dashboard login; bootstrap uses it for the API |
| `ROVERQA_ENCRYPTION_KEY` | required | Encrypts test credentials at rest |
| `ROVER_VISION_BASE_URL`, `ROVER_VISION_MODEL` | required | Vision endpoint (OpenAI-compatible) |
| `ROVERQA_VISION_API_KEY` | `none` | The vision key (local servers accept anything). Bootstrap stores it in Settings → Secrets; agents get it per job |
| `ROVER_VISION_API_KEY_REF` | `secret:ROVERQA_VISION_API_KEY` | Where agents find the key; `env:<VAR>` only for agents that have it in their own env |
| `ROVER_VISION_FAMILY` | `qwen3-vl` | Midscene model family |
| `ROVERQA_BRAIN_MODEL` | `sonnet` | `claude --model` value |
| `ROVERQA_START_RUN_MINUTES` | `0` | Start a discovery run of this length after bootstrap |
| `ROVERQA_CRED_EMAIL`, `ROVERQA_CRED_PASSWORD` | TaskBoard demo account | Test credentials, typed by the agent as `{{cred:email}}` / `{{cred:password}}` |
| `ROVERQA_PORT`, `TASKBOARD_PORT` | `8640`, `8080` | Host ports |
