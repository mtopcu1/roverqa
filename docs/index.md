---
reviewed: 2026-11-30
---

# Docs

Every doc in one table. Start with the [quickstart](quickstart.md); come back here when you need something specific.

```mermaid
flowchart LR
  Q["Quickstart"] --> V["Vision model setup"]
  Q --> M["App modes"]
  M --> A["Add your own app"]
  A --> F["Findings and GitHub issues"]
  A --> H["Agent hosts"]
  Q -. "deeper" .-> R["Reference"]
```

## Use Rover

| Doc | For | Answers |
|---|---|---|
| [quickstart.md](quickstart.md) | Everyone, first | How do I get Rover running against the sample app with Docker Compose? |
| [vision-model-setup.md](vision-model-setup.md) | Everyone | Which vision model, and how do I connect self-hosted vLLM, OpenRouter or another endpoint? |
| [app-modes.md](app-modes.md) | Teams testing their own app | Where should my app run: **App at a URL**, **App next to Rover** or **App inside the agent**? |
| [add-your-app.md](add-your-app.md) | Teams testing their own app | How do I point Rover at my app, reset it and give it test accounts? |
| [personas.md](personas.md) | Teams testing their own app | Who do the agents pretend to be, and how do I change that? |
| [agent-hosts.md](agent-hosts.md) | Anyone running more agents | How do I add a machine that runs agents for control? |
| [settings.md](settings.md) | Admins | Where do secrets go, how do I get an API token, how do I cap usage? |
| [findings.md](findings.md) | Teams testing their own app | How does a suspect become a GitHub issue, what is Rover working on now, and how do I mark one as by design? |
| [github.md](github.md) | Teams testing their own app | How do I give Rover access to my repo: my own GitHub App or a token? |
| [issue-format.md](issue-format.md) | Anyone reading Rover's issues | What's in an issue Rover files? |
| [costs.md](costs.md) | Anyone sizing a fleet | What does an agent-hour cost? |
| [brand.md](brand.md) | Contributors, anyone using the logo | Which logo, colours and fonts does Rover use, and where are the files? |
| [images/README.md](images/README.md) | Maintainers | Which demo stills and clips exist, and how do I make them again? |
| [troubleshooting.md](troubleshooting.md) | Anyone stuck | Something is wrong: where do I look? |
| [faq.md](faq.md) | Anyone evaluating Rover | Can I use my Claude subscription? What isn't Rover? |

## Reference

| Doc | For | Answers |
|---|---|---|
| [reference/glossary.md](reference/glossary.md) | Everyone | What does this word mean here? |
| [reference/architecture.md](reference/architecture.md) | Contributors, coding agents | What runs where, one step end to end, the agent ↔ control protocol |
| [reference/data-model.md](reference/data-model.md) | Contributors, coding agents | Which records exist, their statuses and ids |
| [reference/exploration.md](reference/exploration.md) | Contributors, coding agents | How an agent explores: loop, act check, routes, deep-locate |
| [reference/steering.md](reference/steering.md) | Contributors, coding agents | How control scores and shortlists targets |
| [reference/findings.md](reference/findings.md) | Contributors, coding agents | Finding state machine, gate, repro, repro cause analysis, dedupe, issue sync |
| [reference/map.md](reference/map.md) | Contributors, coding agents | The map behind one interface: who calls it, its parts, startup maintenance |
| [reference/screen-identity.md](reference/screen-identity.md) | Contributors, coding agents | How observations become screens, what the review queue asks, calibration |
| [reference/map-views.md](reference/map-views.md) | Contributors, coding agents | Map page: Screens and Flows tabs, label rules, loops, reviewing uncertain pairs |
| [reference/engine-contract.md](reference/engine-contract.md) | Contributors, coding agents | What agents, control and an optional engine exchange: action facts, leads, verification plans and reports |
| [reference/infra-errors.md](reference/infra-errors.md) | Contributors, coding agents | What happens when the vision or brain service refuses: typed errors, blocked jobs, the run's circuit breaker, the budget preflight |
| [reference/settings.md](reference/settings.md) | Contributors, scripters | Secrets internals, masking, health checks, caps, run metrics, API |
| [reference/api.md](reference/api.md) | Contributors, scripters | Every HTTP route, its auth and operation id (generated) |
| [reference/commands.md](reference/commands.md) | Contributors, admins | Every CLI command and environment variable (generated) |
| [reference/app-instances.md](reference/app-instances.md) | Contributors, coding agents | How control hands each job its own app instance, and the fresh start before every session |
| [reference/hosts.md](reference/hosts.md) | Contributors, host admins | Host enrollment, messages, statuses, agent containers |
| [reference/vision.md](reference/vision.md) | GPU owners | vLLM on Windows (WSL2), measurements, why the vision rules |
| [reference/platform-checks.md](reference/platform-checks.md) | Maintainers, release checkers | The 10-minute check on a real Mac or Windows PC that CI can't run |
| [reference/decisions.md](reference/decisions.md) | Contributors | Why things are built the way they are |
| [security/review-2026-11.md](security/review-2026-11.md) | Admins, contributors | What the November 2026 security review found, how bad each finding is, and what is fixed |
| [security/verify-a-release.md](security/verify-a-release.md) | Admins | Check that a release's images, source archive and SBOM were signed by the release workflow |
| [../SPEC.md](../SPEC.md) | Contributors | The full product spec |

## Proposals

Specs and plans for work that is not built yet. They describe what is proposed, not what `main` does.

| Doc | For | Answers |
|---|---|---|
| [specs/mcp-server.md](specs/mcp-server.md) | Maintainers, contributors | What would an MCP server for coding agents do (tools, personas, asking the user, usage warnings), and what does control need for it? |
| [superpowers/plans/mcp-server.md](superpowers/plans/mcp-server.md) | Contributors, coding agents | In which tasks, with which tests first, would it be built? |

## Writing docs

[STYLE.md](STYLE.md): how every doc here is written.
