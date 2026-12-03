# Architecture

Reference for contributors and coding agents. Rover QA is a TypeScript monorepo (pnpm workspaces). This page explains the packages, how data flows between them and how agents and hosts talk to control. The design reasons are in [SPEC.md](../../SPEC.md); detailed choices are in [decisions.md](decisions.md); terms are in the [glossary](glossary.md).

## Packages

| Package | Runs where | Contains |
|---|---|---|
| `@roverqa/shared` | everywhere | **The contract.** zod schemas + TS types: config, data model, agent protocol, host protocol, REST routes, MCP tools; `openapi.json`; synthetic fixtures |
| `@roverqa/control` | one container | HTTP API, agent and host WebSockets, SQLite + sqlite-vec memory, matcher/embedder, steering, job queue, findings flow, GitHub filing, secret store, health checks, usage caps, run metrics |
| `@roverqa/agent` | each agent container | `roverqa-agent run \| mcp \| doctor`: job runner, Claude Code runner with continuation loop, MCP server, Midscene, repro runner |
| `@roverqa/host` | each agent host | `roverqa-host`: the supervisor that joins control and starts one agent container per job ([hosts.md](hosts.md)) |
| `@roverqa/dashboard` | browser (served by control) | React + Vite UI: setup, overview, live feed, map, queue, findings, runs, personas, usage, settings |

Rule: `control`, `agent`, `host` and `dashboard` never import each other. They share only `@roverqa/shared`. Any change to what crosses a boundary is a change in `shared` first.

## Where things run

```mermaid
flowchart TB
  subgraph agentbox["agent container (one per job)"]
    Claude["claude CLI<br/>(brain, text only)"] -- MCP stdio --> Mcp["roverqa-agent mcp"]
    Mcp --> Run["roverqa-agent run"]
    Run -- "Playwright + Midscene" --> App["app under test"]
  end
  Run -- "one image per call" --> Vision["vision model<br/>(OpenAI-compatible)"]
  Claude -- "text" --> Anthropic["Claude (your subscription)"]
  Run -- "HTTPS + one WebSocket<br/>(agent dials out)" --> Control
  Sup["roverqa-host<br/>(supervisor, optional)"] -- "WebSocket (dials out)" --> Control
  Sup -- "Docker API: start / remove" --> agentbox
  subgraph Control["control (one container)"]
    API["API /api/v1 · agent + host WS"] --> DB[("SQLite + sqlite-vec<br/>blobs")]
    Emb["e5 embedder"] --> DB
  end
  Browser["browser"] -- "REST + SSE" --> Control
```

Screenshots go from the agent to the vision model and to control's blob store. They never go to Claude.

## Data flow of one step

1. **Brain** (Claude Code, headless) calls an MCP tool, e.g. `act("open the first task")`. It sees only text (`MCP_TOOLS` in `shared/src/mcp.ts`).
2. **Agent MCP server** runs Midscene `aiAct`. Midscene plans, locates and acts in atomic **sub-steps** (`SubStep`: plan thought, locate prompt → pixel rect, action type, typed text, the plan's screenshot, tokens).
3. After the act, the agent takes the after-screenshot and applies the **vision cost rules**. If the screenshot is near-identical to the last one, it reuses the description. Otherwise it asks the vision model for a structured `ScreenDescription` (one image, temperature 0). Plan screenshots where navigation happened become observations too, so screens passed through inside one act still reach the map.
4. The agent uploads new blobs (`PUT /api/v1/agent/blobs/{sha256}`), sends each `ScreenObservation`, and calls the `screen.identify` RPC. Control embeds the canonical text and matches: route prediction → identity key → cosine against canonicals. In the **grey zone** it returns candidates; the agent runs the vision check and reports the choice with `screen.resolve_grey_zone`.
5. The agent sends the `Step` (durable, seq-numbered) and `usage` records. Control stores them raw, updates the derived map incrementally and pushes `step.created` / `map.updated` to the dashboard over SSE.
6. The brain gets back text: outcome, screens passed through, "you're on Tasks › Detail (known, visited 12×)".

## Memory layers

- **Raw (append-only, the source of truth):** runs, jobs, agent sessions (with start state and environment), steps with sub-steps, screen observations (structured description, canonical text, embedding), user corrections, findings and their events, usage records, account-limit samples.
- **Derived (recomputable):** screens, `screen_members` (observation → screen), transitions (edges), flows, uncertain pairs. Each row carries the `derivation_id` that wrote it.
- **One interface:** everything outside the map reads and writes it through `MapProvider` ([map.md](map.md)).
- **Recompute** = clear the derived tables, replay observations in capture order through the matcher, then apply corrections. Corrections are anchored on observation ids, so they survive. `map_version` tells the dashboard to refetch.

SQLite schema: `packages/control/migrations/` (`0001_init.sql`, then the numbered migrations after it). Vectors live in sqlite-vec `vec0` tables (`vec_observations`, `vec_flow_intents`, `vec_findings`), partitioned by project. Their rowids match the owning tables.

## Findings flow

`report_suspect` → the agent asks the symptom question once and attaches the answer and the last act's verification → `finding.suspect` (durable) → control's **gate** stores `suspect` or `rejected_at_gate` → known limit? → duplicate of a confirmed bug? → **repro job** on a fresh app: the recorded steps replayed N times, symptom check per attempt → `reproduced` (≥ 2/3), `flaky` (1/3) or `not_reproduced` (0/3) → dedupe → `confirmed` → evidence branch + GitHub issue with `raw/<sha>/` image links → `filed`. The allowed transitions are in `FINDING_TRANSITIONS`; details in [findings.md](findings.md), setup in [docs/findings.md](../findings.md).

## Agent ↔ control protocol

Defined in `shared/src/protocol.ts` (`AgentMessage`, `ControlMessage`, `RPC_METHODS`). The supervisor's protocol is in `shared/src/host-protocol.ts` ([hosts.md](hosts.md)).

- **Connect:** the agent opens `wss://<control>/api/v1/agent/ws` with `Authorization: Bearer <agent token>`, then sends `hello` (protocol version, identity, capabilities, resume state). Control replies `welcome` (agent id, resume token, heartbeat interval, last agent seq stored) or `reject` and closes (4001 bad token, 4002 version, ...).
- **Every frame:** `{ v, id, ts, type, payload }`. **Durable frames** also carry `seq`.
- **Agent → control:** `heartbeat`, `ack`, `rpc.request`, and durable `job.accepted/rejected/status`, `session.started/ended`, `observation`, `step`, `finding.suspect`, `repro.result`, `usage`, `account_limits`; plus `log`.
- **Control → agent:** `welcome`, `reject`, `heartbeat.ack`, `ack`, `rpc.response`, and durable `job.assign` (job, persona, brain and vision config, briefing, credentials, resolved `secret:` refs such as the Claude token and the vision key, repro plan), `job.stop` (graceful, grace period), `agent.command` (pause/resume/wipe/reset/update), `vision.update`.
- **Resume:** each side persists unacked durable frames. On reconnect, `hello.resume.last_control_seq` and `welcome.last_agent_seq` say where to restart. Receivers drop seqs they have already processed, and records are upserted by id. While control is unreachable, the agent keeps working and buffers to disk. At start, the agent drops a torn line left by a crash and rewrites its outbox file, so the next frame can't be glued onto the torn bytes. An unreadable outbox `state.json` is moved aside and rebuilt from the log. On a full disk, a small reserve file is given back so the job's last status is still written (AF5). If `welcome.last_agent_seq` is at or past the agent's own next seq (its buffer was wiped under the same identity), the agent renumbers its waiting frames to follow it, so control doesn't drop them as duplicates. The agent's reconnect delay doubles (up to 30 s) and resets only when control acks a frame, so a frame control keeps refusing doesn't make the agent reconnect every second.
- **Identity:** several agents may share one agent token, so a `hello` that names an existing agent id must also carry that agent's resume token from its last `welcome`; otherwise control answers `reject` (`bad_token`) and the connected agent keeps its socket.
- **Scoping:** an agent token (with the resume token) proves which agent is talking, not what it may touch. Every job, session, finding, claim and project id in an agent's messages and RPCs must belong to a job control assigned to that agent (`ws/scope.ts`). A project's memory needs a job the agent holds now (`assigned` to `stopping`): `screen.identify`, `screen.resolve_grey_zone`, `memory.route` and `finding.dedupe_hint` are refused once the job ends, and observations and usage records without a job id are kept only up to 15 min after it (late frames from the outbox). A durable message that reaches outside is logged, acked and dropped, so it cannot wedge the outbox. An RPC that does so is answered `not_found`. Live `repro.progress` frames are checked the same way (own job, that job's finding) and dropped otherwise.
- **Heartbeat:** every 15 s; 3 missed = offline. The agent and the supervisor keep the heartbeat interval control sends within 1 s to 5 min, and a stop grace within 10 min (`boundedMs` in `shared/src/host-protocol.ts`).

## Secrets on the wire

```mermaid
flowchart LR
  UI["Settings → Secrets"] -- "PUT /settings/secrets/NAME" --> Store[("secrets table<br/>AES-256-GCM")]
  Store -- "resolved at job start" --> Assign["job.assign (in memory)"]
  Assign -- WebSocket --> Agent
  Agent -- "env of the claude child only" --> Claude["claude CLI"]
  Agent -- "Authorization header" --> Vision["vision endpoint"]
```

Config never holds a value, only a ref: `secret:NAME` (control's store) or `env:NAME` (the process's own env). The supervisor on a host never sees secrets: they go from control to the agent inside `job.assign`. Details: [settings.md](settings.md#secrets).

## Dashboard API

The route table `API_ROUTES` in `shared/src/api.ts` drives control's handlers, the dashboard client and `packages/shared/openapi.json`. All routes are under `/api/v1`, except Connect GitHub, under `/api/github`. They cover auth and tokens, projects/personas/credentials/settings, runs/jobs/sessions/steps, agents, map (snapshot, screen detail, observations, corrections, uncertain pairs, recompute), findings, usage (records + chart summary), blobs, and the SSE live feed (`LiveEvent`).

## Fixtures

`packages/shared/fixtures/taskboard/` is a synthetic dataset of a made-up task-tracker app: 3 runs, ~160 steps, 15 screens, 6 flows, 6 findings (filed, confirmed, suspect), corrections, uncertain pairs, claims and usage. The placeholder PNGs (`fixtures/blobs/`) are generated rectangles with labels. `pnpm gen` regenerates the fixtures deterministically, and tests validate every file against the schemas and check that references between files resolve.
