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

## Licence
Apache-2.0

## Contributing to docs

See [docs/STYLE.md](docs/STYLE.md): short sections, copy-paste instructions, diagrams.
