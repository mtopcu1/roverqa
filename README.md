<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/rover-lockup-on-dark.svg">
    <img alt="Rover QA" src="docs/assets/brand/rover-lockup-on-light.svg" width="320">
  </picture>
</h1>

<p align="center"><strong>An AI that explores your app and files the bugs it finds.</strong></p>
<p align="center">open source · vision-only · self-hosted</p>
<p align="center"><a href="https://scorecard.dev/viewer/?uri=github.com/mtopcu1/roverqa"><img alt="OpenSSF Scorecard" src="https://api.scorecard.dev/projects/github.com/mtopcu1/roverqa/badge"></a></p>

## What it is

Rover QA runs AI agents that use your web app the way a person does: they look at screenshots and click and type. Claude Code plans what to try; a vision model you choose reads the screen. The agents share a map of the screens they have found. When one hits something that looks like a bug, Rover replays it on a fresh copy of the app. The ones that reproduce become GitHub issues with screenshots and replay steps.

<p align="center">
  <a href="docs/images/demo-live-feed.mp4"><img src="docs/images/demo-live-feed.gif" width="800" alt="Clip: the dashboard's Live feed while an agent explores the TaskBoard sample app, with the screenshot it acted on, the click it made and what it saw"></a>
</p>

> **Status:** early, v0.1, used by one maintainer. Web apps in a browser; Docker Compose or agent hosts on Linux. Expect rough edges.

## What it does

- **Explores** your app through the screen only: no selectors, no test scripts, whatever stack the web app uses.
- **Builds** a shared map of screens, routes and flows. You can see and correct it in the dashboard.
- **Runs fleets** of personas (a tech novice, a toddler, a keyboard-only user, a saboteur, ...) on a mission (a goal in plain text) or in open discovery.
- **Reports, doesn't fix:** each suspect is checked, replayed on a fresh app (3 attempts by default) and deduplicated before it becomes an issue.

## Tour

The pictures show the TaskBoard sample app.

### 1. Launch a run

Press **Launch**, write a mission or leave it empty to explore, tick the personas and pick the hosts their agents run on.

![The Launch sheet: a mission in plain text, two personas ticked, and the agent hosts with their free slots](docs/images/launch.png)

<a href="docs/images/demo-launch.mp4"><img src="docs/images/demo-launch.gif" width="800" alt="Clip: Launch, a mission typed in, a second persona ticked, the hosts and their slots, then the new run on Runs"></a>

### 2. Watch the agent

**Live feed** follows one agent step by step: the screenshot it acted on, the action and what it saw after.

![Live feed for one agent: the step list, the screenshot after the action and the agent's note on what it saw](docs/images/agent-view.png)

<a href="docs/images/demo-agent.mp4"><img src="docs/images/demo-agent.gif" width="800" alt="Clip: one agent watched live in the Live feed, the Action and After views, an older step, then Follow live"></a>

### 3. The map grows

The agents share one map of the screens they found and the transitions between them; you can correct it on **Map**.

![Map page: the screens of the sample app the agents found, joined by the transitions between them](docs/images/map.png)

<a href="docs/images/demo-map-grows.mp4"><img src="docs/images/demo-map-grows.gif" width="800" alt="Clip, time-lapse: the Map page during a run, the screens and transitions the agents found"></a>

### 4. The queue

**Queue** lists the repro jobs running now and the ones waiting, in the order agents take them; **Watch live** opens the agent on a running one.

![Queue page: running and queued repro jobs with their stage, layer and attempt](docs/images/queue.png)

<a href="docs/images/demo-queue.mp4"><img src="docs/images/demo-queue.gif" width="800" alt="Clip: the Queue page, repro jobs running now and the ones waiting, row by row"></a>

### 5. A finding with its repro layers

Each suspect is replayed on a fresh app, 3 attempts per layer, and the finding shows which layer confirmed it: **Direct**, **Recorded cause** or **Inferred cause**.

![A confirmed finding: its repro layer badge, the short repro path and the full recorded path below it](docs/images/finding-repro.png)

<a href="docs/images/demo-repro.mp4"><img src="docs/images/demo-repro.gif" width="800" alt="Clip: a confirmed finding, its repro layer badge and direct path, then the full recorded path opened"></a>

### 6. The GitHub issue

A confirmed finding becomes a GitHub issue with a summary, the replay steps and the evidence screenshots.

![A GitHub issue filed by Rover: summary, replay steps and the evidence screenshots](docs/images/issue.png)

<a href="docs/images/demo-finding-to-issue.mp4"><img src="docs/images/demo-finding-to-issue.gif" width="800" alt="Clip: a filed finding with its lifecycle, then the GitHub issue Rover filed for it"></a>

### 7. Personas

New projects start with a preset cast of 10 personas, each with its own screen size and habits; edit them or add your own on **Personas**.

![Personas page: the preset cast as cards with picture, name, style and habits](docs/images/personas.png)

<a href="docs/images/demo-personas.mp4"><img src="docs/images/demo-personas.gif" width="800" alt="Clip: the persona cards, a habit chip, then one persona's edit sheet, closed without saving"></a>

### 8. Settings and health

**Settings → Health** checks every part, from control and the vision model to the agents, the target app and GitHub.

![Settings, Health: every check green, from control and the vision model to the target app and GitHub](docs/images/settings-health.png)

<a href="docs/images/demo-settings.mp4"><img src="docs/images/demo-settings.gif" width="800" alt="Clip: Settings, Health with every check, then Agents & hosts, Add host and copying the join command"></a>

### 9. Themes

**Settings → Appearance** switches the dashboard between four themes.

![The dashboard in its four themes side by side: Mission, Mars, Signal and Terrain](docs/images/appearance-themes.png)

<a href="docs/images/demo-themes.mp4"><img src="docs/images/demo-themes.gif" width="800" alt="Clip: Settings, Appearance switching from Mission to Mars, Signal and Terrain, then the Overview"></a>

### 10. Usage

**Usage** charts your Claude account usage, Rover's share of it, the burn rate, usage per persona and tokens per confirmed finding.

![Usage page: account usage, Rover's share of brain tokens, the burn rate and usage per persona](docs/images/usage.png)

<a href="docs/images/demo-usage.mp4"><img src="docs/images/demo-usage.gif" width="800" alt="Clip: the Usage page, the list price, the burn-rate forecast, 7 days to 30 days and usage per persona"></a>

All stills and clips, and how to record them again: [docs/images](docs/images/README.md).

## How it works

```mermaid
flowchart LR
  Brain["Brain<br/>Claude Code"] -- "text tools" --> Agent
  Agent -- screenshots --> Vision["Vision model<br/>(your GPU or hosted)"]
  Agent -- "clicks and types" --> App["Your app"]
  Agent -- "steps, screens, suspects" --> Control["Control + dashboard"]
  Control -- "confirmed bugs" --> GitHub["GitHub issues"]
```

- **Brain:** Claude Code (official `claude` CLI) on your own Claude subscription.
- **Eyes and hands:** [Midscene.js](https://github.com/web-infra-dev/midscene) with any OpenAI-compatible vision model: self-hosted vLLM, OpenRouter or another endpoint.

## Quickstart

1. **Clone** the repo and create a Claude token with `claude setup-token`.
2. **Configure:** copy `deploy/.env.example` to `deploy/.env` and set an admin password, an encryption key, your vision endpoint and `ROVERQA_START_RUN_MINUTES=15` (or start runs yourself with **Launch**).
3. **Add the Claude CLI** to your agent image. Rover QA does not include it ([quickstart](docs/quickstart.md), step 5).
4. **Start:** `docker compose -f deploy/docker-compose.yml up -d --build`, handing it your Claude token once.
5. **Watch:** open `http://localhost:8640` → **Live feed**. An agent explores the TaskBoard sample app.

Recommended for parallel agents: `deploy/app-inside-agent.yml`, where every job gets its own fresh app ([a fresh app for every job](docs/quickstart.md#recommended-a-fresh-app-for-every-job)). macOS and Windows: [Docker Desktop notes](docs/quickstart.md#macos-and-windows).

Full steps: [docs/quickstart.md](docs/quickstart.md). Then [vision model setup](docs/vision-model-setup.md), [app modes](docs/app-modes.md) (where your app runs) and [add your own app](docs/add-your-app.md).

## Important

> [!IMPORTANT]
> **Your Claude subscription:** Rover runs the official `claude` CLI with a token **you** create (`claude setup-token`) and store in **Settings → Secrets**. You are responsible for using it within Anthropic's terms. See the [FAQ](docs/faq.md#can-i-use-my-claude-subscription).

> [!WARNING]
> **Test credentials only.** Never give Rover real accounts or real data. Screenshots and steps end up in issues, and issues can be public.

Rover is **not** a regression test suite, a DOM/API tester or a fixer: [what Rover is not](docs/faq.md#what-rover-is-not).

## Docs

| Start here | Then |
|---|---|
| [Quickstart](docs/quickstart.md) | [All docs](docs/index.md) |
| [Vision model setup](docs/vision-model-setup.md) | [Troubleshooting](docs/troubleshooting.md) |
| [Add your own app](docs/add-your-app.md) | [FAQ](docs/faq.md) |

## Development

Requires Node 22 and pnpm (version pinned in `package.json`).

```sh
pnpm install
pnpm typecheck && pnpm lint && pnpm test
pnpm build
pnpm gen        # regenerate packages/shared/openapi.json and the sample fixtures
```

| Package | What |
|---|---|
| [`packages/shared`](packages/shared) | The contract: zod schemas and types for config, data model, agent and host protocols, REST API (+ `openapi.json`), MCP tools; synthetic sample fixtures |
| [`packages/control`](packages/control) | Control server: API, map, steering, findings, health, and the SQLite schema (`migrations/`) |
| [`packages/agent`](packages/agent) | The agent (`roverqa-agent run`, `mcp`, `doctor`): brain, Midscene executor, gate and repro |
| [`packages/host`](packages/host) | The agent-host supervisor (`roverqa-host`) |
| [`packages/dashboard`](packages/dashboard) | React + Vite dashboard |
| [`deploy`](deploy) | Docker Compose stack, images, first-start bootstrap |
| [`e2e`](e2e) | End-to-end test of the whole stack (fake brain, mock vision) |

Internals: [architecture](docs/reference/architecture.md), [decisions](docs/reference/decisions.md), [spec](SPEC.md). Writing docs: [docs/STYLE.md](docs/STYLE.md).

## Contributing and security

- **Contribute:** [CONTRIBUTING.md](CONTRIBUTING.md) has the dev setup and the checks a PR must pass. Contributors sign the [CLA](CLA.md) once.
- **Report a security issue** privately, not in a public issue: see [SECURITY.md](SECURITY.md).
- **Conduct:** [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Licence

Rover QA is licensed under the [GNU AGPL-3.0](LICENSE); commercial licences are available from the copyright holder. [LICENSING.md](LICENSING.md) is a plain-language guide.
