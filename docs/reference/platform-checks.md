# Platform checks on a real Mac and Windows PC

A 10-minute manual check of the [quickstart](../quickstart.md#macos-and-windows) with Docker Desktop, for what CI can't run. Hosted macOS and Windows runners have no Docker Desktop, so a person runs this on a real machine before a release or a demo.

| Machine | Needed? |
|---|---|
| Windows PC | Yes, before every release or demo that Windows users will see |
| Mac | Optional. The first Mac user's 10-minute check counts. Until then, CI's linux arm64 job runs the same arm64 images Docker Desktop runs on Apple Silicon |

## What CI already checks

`platform-smoke` (`.github/workflows/platform-smoke.yml`) runs on every pull request that touches `deploy/`, `scripts/` or the quickstart, and weekly.

```mermaid
flowchart LR
  PR["pull request"] --> L1["linux amd64<br/>both stacks, built"]
  PR --> L2["linux arm64<br/>both stacks, built"]
  PR --> M["macOS<br/>zsh, BSD tools, docker stubbed"]
  PR --> W["Windows<br/>PowerShell, line endings, docker stubbed"]
  PR -.-> MD["macOS Intel + Colima<br/>best effort"]
```

| Part | CI | This check |
|---|---|---|
| Images build and both stacks start, on amd64 and arm64 | ✅ Linux | Docker Desktop's VM, file sharing and socket |
| Control health, dashboard, sample app, supervisor joins | ✅ Linux | ✅ again on Docker Desktop |
| A job container starts (TaskBoard inside, Chromium) | ✅ Linux (`docker run`) | ✅ started by the supervisor through Docker Desktop's socket (doctor) |
| zsh `read`, `openssl`, BSD `grep` and `xargs` | ✅ macOS, `docker` stubbed | ✅ for real |
| PowerShell commands, line endings after a Windows clone | ✅ Windows, `docker` stubbed | ✅ for real |
| Docker Desktop settings: memory, WSL 2, file sharing | ❌ | ✅ |
| The browser on the machine opens the dashboard | ❌ | ✅ |

## Before you start

| You need | Check with |
|---|---|
| Docker Desktop, set up as in [set up Docker first](../quickstart.md#set-up-docker-first) | `docker compose version` shows v2.17 or newer |
| Git. On Windows: PowerShell 7.2 or newer | `git --version`, `$PSVersionTable.PSVersion` |
| Nothing else: no Claude token, no vision key | |

Each step below takes one command. Steps that differ have one block per system: run only yours.

## Steps

1. **Clone** the branch to check, into a new folder (PowerShell on Windows, zsh on macOS):

   ```bash
   git clone --branch <BRANCH> https://github.com/mtopcu1/roverqa.git roverqa-check && cd roverqa-check && git ls-files --eol packages/agent/bin/roverqa-agent.mjs deploy/agent-entrypoint.sh
   ```

   - `<BRANCH>`: `main`, or a pull request's branch before it is merged.

   You should see `w/lf` and `attr/text=auto eol=lf` on both lines. `w/crlf` means the containers would fail to start. In PowerShell 7, `&&` and `cd` work as shown.

2. **Write the settings file** with fresh keys, a placeholder vision endpoint and a run that bootstrap should refuse to start.

   Windows (PowerShell, in `roverqa-check`):

   ```powershell
   Copy-Item deploy/.env.example deploy/.env; $pw = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(24)); $key = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)); (Get-Content deploy/.env) -replace '^ROVERQA_ADMIN_PASSWORD=.*', "ROVERQA_ADMIN_PASSWORD=$pw" -replace '^ROVERQA_ENCRYPTION_KEY=.*', "ROVERQA_ENCRYPTION_KEY=$key" -replace '^ROVER_VISION_BASE_URL=.*', 'ROVER_VISION_BASE_URL=http://host.docker.internal:8000/v1' -replace '^ROVER_VISION_MODEL=.*', 'ROVER_VISION_MODEL=check' -replace '^ROVERQA_START_RUN_MINUTES=.*', 'ROVERQA_START_RUN_MINUTES=15' | Set-Content deploy/.env; "Admin password: $pw"
   ```

   macOS (zsh, in `roverqa-check`):

   ```bash
   cp deploy/.env.example deploy/.env && pw=$(openssl rand -base64 24) && key=$(openssl rand -hex 32) && PW=$pw KEY=$key perl -pi -e 's/^ROVERQA_ADMIN_PASSWORD=.*/ROVERQA_ADMIN_PASSWORD=$ENV{PW}/; s/^ROVERQA_ENCRYPTION_KEY=.*/ROVERQA_ENCRYPTION_KEY=$ENV{KEY}/; s|^ROVER_VISION_BASE_URL=.*|ROVER_VISION_BASE_URL=http://host.docker.internal:8000/v1|; s/^ROVER_VISION_MODEL=.*/ROVER_VISION_MODEL=check/; s/^ROVERQA_START_RUN_MINUTES=.*/ROVERQA_START_RUN_MINUTES=15/' deploy/.env && echo "Admin password: $pw"
   ```

   You should see `Admin password: …`. Keep it for step 4.

3. **Start the quickstart stack** with the documented step 6 command. Press Enter at the token prompt without typing anything. The first build takes 5–15 minutes; start the clock after it.

   Windows (PowerShell):

   ```powershell
   $env:CLAUDE_CODE_OAUTH_TOKEN = Read-Host 'Claude token' -MaskInput; docker compose -f deploy/docker-compose.yml up -d --build; Remove-Item Env:CLAUDE_CODE_OAUTH_TOKEN
   ```

   macOS (zsh):

   ```bash
   read -rs 'CLAUDE_CODE_OAUTH_TOKEN?Claude token: ' && export CLAUDE_CODE_OAUTH_TOKEN && docker compose -f deploy/docker-compose.yml up -d --build
   ```

   You should see every container `Started` or `Healthy`, and `bootstrap` `Exited`, without an error.

4. **Check the stack** (both systems):

   ```bash
   docker compose -f deploy/docker-compose.yml ps -a && docker compose -f deploy/docker-compose.yml logs bootstrap agent
   ```

   You should see `control`, `taskboard`, `taskboard-verify` and `agent` as `healthy`, `bootstrap` exited with code 0, and these lines:

   ```text
   bootstrap-1  | [bootstrap] not starting a run: the brain has no Claude token yet. …
   agent-1      | {"t":"…","level":"info","component":"agent","msg":"connected to control as agt_… (0 buffered frames resent)"}
   ```

   Then check that control answers (Windows: PowerShell; macOS: `curl -s http://localhost:8640/api/v1/health`):

   ```powershell
   Invoke-RestMethod http://127.0.0.1:8640/api/v1/health
   ```

   You should see `ok` `True` and the `version`. Use `127.0.0.1` in PowerShell: `localhost` times out there, because Windows tries `::1` first and the stack listens on `127.0.0.1` only.

   Then open `http://localhost:8640` in the machine's browser and sign in with the admin password from step 2: the dashboard opens. `http://localhost:8080` shows TaskBoard.

5. **Switch to the App inside the agent stack** (both systems; empty token again):

   ```bash
   docker compose -f deploy/docker-compose.yml down && docker compose -f deploy/app-inside-agent.yml up -d --build
   ```

   Then check the supervisor (Windows: PowerShell; macOS: the quickstart's `grep` command works too):

   ```powershell
   docker compose -f deploy/app-inside-agent.yml logs bootstrap host | Select-String 'app inside|joined control'
   ```

   You should see `app inside the agent at http://localhost:8080: every job gets its own fresh copy` and `joined control`.

6. **Let the supervisor start a container through Docker Desktop.** In the dashboard, go to **Settings → Agents & hosts**, open the row menu of the host `local` and pick **Run doctor**.

   You should see the doctor's results within a minute. The row `agent: Claude CLI installed` fails with `claude not found`: expected, the check image has no Claude CLI. Every other row about Docker, the image and control passes. A `Docker is not reachable` row means the socket mount doesn't work on this machine.

7. **Uninstall** with the documented command for your shell: [Uninstall](../quickstart.md#uninstall) (zsh) or [uninstall on Windows](../quickstart.md#uninstall-on-windows) (PowerShell). Run it in `roverqa-check`.

   Check it works (both systems):

   ```bash
   docker ps -a --filter label=io.roverqa.kind=agent
   ```

   You should see only the header line, and the `roverqa-check` folder is gone.

## Report the result

Post one line per machine on the pull request or release issue:

```text
platform check: <OS> <OS_VERSION>, <CPU>, Docker Desktop <DOCKER_DESKTOP_VERSION>: steps 1-7 pass
```

- `<OS>`, `<OS_VERSION>`: e.g. `Windows 11 24H2` or `macOS 26.1`.
- `<CPU>`: `Intel`, `AMD` or `Apple M3`, for example.
- `<DOCKER_DESKTOP_VERSION>`: from **Docker Desktop → About**.

For a failure, name the step and paste the error line instead of `pass`.

## Troubleshooting

| Error | Fix |
|---|---|
| Step 1 shows `w/crlf` | The branch's `.gitattributes` doesn't make every text file LF (`* text=auto eol=lf`): report it. Don't build from that clone. |
| `Read-Host : A parameter cannot be found that matches parameter name 'MaskInput'` | That's Windows PowerShell 5.1. Run `pwsh` and repeat the step. |
| Build stops with `exit code: 137` or containers exit `137` | Too little memory for Docker Desktop: [set up Docker first](../quickstart.md#set-up-docker-first). |
| `mounts denied` | The clone is outside Docker Desktop's shared folders: clone under your home folder. |
| `port is already allocated` | Another stack or app uses 8640 or 8080. `docker ps`, stop it, then repeat the step. |
| Anything else | [Troubleshooting on macOS and Windows](../quickstart.md#troubleshooting-on-macos-and-windows), then [troubleshooting.md](../troubleshooting.md). |
