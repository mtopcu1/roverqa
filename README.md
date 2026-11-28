<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/rover-lockup-on-dark.svg">
    <img alt="Rover QA" src="docs/assets/brand/rover-lockup-on-light.svg" width="320">
  </picture>
</h1>

<p align="center"><strong>An AI that explores your app and files the bugs it finds.</strong></p>
<p align="center">open source · vision-only · runs on your own GPU</p>

A fleet of AI testers that use your app by looking at the screen, remember every screen they've seen, and report confirmed bugs as GitHub issues with screenshots and replay steps.

<p align="center">
  <a href="docs/images/demo-live-feed.mp4"><img src="docs/images/live-feed.png" width="800" alt="Rover QA dashboard, Live feed: an agent exploring the TaskBoard sample app, with the screenshot it acted on, the click it made and what it saw"></a>
</p>

> **Status:** M1 in progress. Web apps in a browser, Docker Compose or agent hosts on Linux. Expect rough edges.

## What it does

- **Explores** your app through the screen only: no selectors, no test scripts, any tech stack.
- **Remembers** a shared map of screens, routes and flows. You can see and correct it in the dashboard.
- **Runs fleets** of personas (a tech novice, a toddler, a keyboard-only user, a saboteur, ...) on a mission (a goal in plain text) or in open discovery.
- **Reports, never fixes:** every suspect is checked, replayed 3 times on a fresh app and deduplicated before it becomes an issue.

| The map the agents build | A bug filed as a GitHub issue |
|---|---|
| <img src="docs/images/map.png" width="400" alt="Map page: the screens of the sample app the agents found, joined by the transitions between them"> | <img src="docs/images/issue.png" width="400" alt="A GitHub issue filed by Rover: summary, replay steps and the evidence screenshots"> |

## See it work

| From finding to issue | The map growing during a run |
|---|---|
| <a href="docs/images/demo-finding-to-issue.mp4"><img src="docs/images/demo-finding-to-issue.gif" width="400" alt="Clip: a finding confirmed after 3 repros on a fresh app, then the GitHub issue Rover filed for it"></a> | <a href="docs/images/demo-map-grows.mp4"><img src="docs/images/demo-map-grows.gif" width="400" alt="Clip, time-lapse: the map of the sample app gaining screens and transitions while two agents explore"></a> |

More clips (click for the MP4): [live feed](docs/images/demo-live-feed.mp4) · [Settings: health and Add host](docs/images/demo-settings.mp4) · [themes](docs/images/demo-themes.mp4). All of them: [docs/images](docs/images/README.md).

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

1. **Clone and configure:** `git clone`, then copy `deploy/.env.example` to `deploy/.env` and set an admin password, a key and your vision endpoint.
2. **Start:** `docker compose -f deploy/docker-compose.yml up -d --build`, handing it your Claude token once.
3. **Watch:** open `http://localhost:8640` → **Live feed**. An agent explores the TaskBoard sample app.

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

## Licence

Rover QA is free software under the [GNU AGPL-3.0](LICENSE). Individuals, researchers and open-source projects can use it for free. Companies that cannot comply with the AGPL can buy a commercial licence. See [LICENSING.md](LICENSING.md).
