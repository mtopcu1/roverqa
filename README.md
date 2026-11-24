# Rover QA

A vision-only AI tester with memory. Rover uses your app the way a user does, by looking at the screen. It remembers every screen and route it has seen, and reports bugs as GitHub issues with screenshots and repro steps.

> **Status:** planning / pre-alpha. Nothing usable yet. See [SPEC.md](SPEC.md) for the M1 design.

## What it does
- **Explores** any app (web or desktop) purely through the screen, so it works with any tech stack.
- **Remembers:** it builds a map of screens, routes and flows that you can view and correct in a dashboard.
- **Runs continuously**, in fleets of configurable personas, in mission mode (a goal in plain text) or discovery mode.
- **Reports, never fixes:** confirmed, deduplicated bugs become GitHub issues with evidence, ready for a developer or a coding agent to pick up.

## What it uses
- **Brain:** Claude Code, on your own Claude subscription (official CLI, your own login).
- **Eyes and hands:** [Midscene.js](https://github.com/web-infra-dev/midscene) with any OpenAI-compatible vision model, local (Ollama, vLLM) or cloud.

## Important
- **Claude subscription mode** runs the official `claude` CLI with *your* login token, which you create yourself. You are responsible for using it within Anthropic's terms.
- **Use test credentials only.** Never give Rover real accounts. Evidence (screenshots, steps) may end up in issues, and issues can be public.

## Try it
One command starts control + dashboard, the TaskBoard sample app and one agent: see [docs/quickstart.md](docs/quickstart.md).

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
| [`packages/shared`](packages/shared) | The contract: zod schemas and types for config, data model, agent protocol, REST API (+ `openapi.json`), MCP tools; synthetic sample fixtures |
| [`packages/control`](packages/control) | Control server (stub) and the SQLite schema (`migrations/`) |
| [`packages/agent`](packages/agent) | Supervisor, agent and MCP server (stub) |
| [`packages/dashboard`](packages/dashboard) | React + Vite dashboard (stub) |
| [`deploy`](deploy) | Docker Compose stack, images, first-start bootstrap |
| [`e2e`](e2e) | End-to-end test of the whole stack (fake brain, mock vision) |

See [docs/architecture.md](docs/architecture.md) for the data flow and protocol, and [docs/decisions.md](docs/decisions.md) for builder decisions.

## Licence
Apache-2.0

## Contributing to docs

See [docs/STYLE.md](docs/STYLE.md): short sections, copy-paste instructions, diagrams.
