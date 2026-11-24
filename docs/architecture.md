# Architecture overview

Rover QA is a TypeScript monorepo (pnpm workspaces). This page explains the packages, how data flows between them and how the agent talks to control. The design reasons are in [SPEC.md](../SPEC.md); detailed choices are in [decisions.md](decisions.md).

## Packages

| Package | Runs where | Contains | State in M1 step 2 |
|---|---|---|---|
| `@roverqa/shared` | everywhere | zod schemas + TS types: config, data model, agent protocol, REST routes, MCP tools; `openapi.json`; synthetic fixtures | **the contract** (this step) |
| `@roverqa/control` | one container | HTTP API, agent WebSocket, SQLite + sqlite-vec memory, matcher/embedder, job queue, findings flow, evidence store | stub + SQLite migration |
| `@roverqa/agent` | each test machine | `roverqa supervise \| run \| mcp \| doctor`: supervisor, Claude Code runner with continuation loop, MCP server, Midscene | stub |
| `@roverqa/dashboard` | browser (served by control) | React + Vite UI: setup, map, agents, live feed, findings, usage | stub |

Rule: `control`, `agent` and `dashboard` never import each other. They share only `@roverqa/shared`. Any change to what crosses a boundary is a change in `shared` first.

## Where things run

```
┌─ test machine (container or Windows VM) ─────────────────────────────────────┐
│ app under test ◄── screen ── Midscene (library) ◄── roverqa mcp ◄─MCP─ claude │
│                                                        │  (brain, text only)  │
│                                     vision model ◄─────┤ (OpenAI-compatible)  │
└────────────────────────────────────────────────────────┼─────────────────────┘
                                                         │ HTTPS + one WebSocket (agent dials out)
┌─ control (one container) ──────────────────────────────▼─────────────────────┐
│ API /api/v1 · agent WS · SQLite + sqlite-vec · e5 embedder · queue · blobs   │
│ dashboard (static files) ◄── REST + SSE ── browser                           │
└──────────────────────────────────────────────────────────────────────────────┘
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
- **Recompute** = clear the derived tables, replay observations in capture order through the matcher, then apply corrections. Corrections are anchored on observation ids, so they survive. `map_version` tells the dashboard to refetch.

SQLite schema: `packages/control/migrations/0001_init.sql`. Vectors live in sqlite-vec `vec0` tables (`vec_observations`, `vec_flow_intents`, `vec_findings`), partitioned by project. Their rowids match the owning tables.

## Findings flow

`report_suspect` → the agent's **gate** (symptom vision check on a crop + the last act's verification) → `finding.suspect` (durable) → control stores `suspect` or `rejected_at_gate` → known limit? → duplicate of a confirmed bug? → **repro job** on a fresh app: the recorded steps replayed N times, symptom check per attempt → `reproduced` (≥ 2/3), `flaky` (1/3) or `not_reproduced` (0/3) → dedupe → `confirmed` → evidence branch + GitHub issue with `raw/<sha>/` image links → `filed`. The allowed transitions are in `FINDING_TRANSITIONS`; details and setup in [findings.md](findings.md).

## Agent ↔ control protocol

Defined in `shared/src/protocol.ts` (`AgentMessage`, `ControlMessage`, `RPC_METHODS`).

- **Connect:** the agent opens `wss://<control>/api/v1/agent/ws` with `Authorization: Bearer <agent token>`, then sends `hello` (protocol version, identity, capabilities, resume state). Control replies `welcome` (agent id, resume token, heartbeat interval, last agent seq stored) or `reject` and closes (4001 bad token, 4002 version, ...).
- **Every frame:** `{ v, id, ts, type, payload }`. **Durable frames** also carry `seq`.
- **Agent → control:** `heartbeat`, `ack`, `rpc.request`, and durable `job.accepted/rejected/status`, `session.started/ended`, `observation`, `step`, `finding.suspect`, `repro.result`, `usage`, `account_limits`; plus `log`.
- **Control → agent:** `welcome`, `reject`, `heartbeat.ack`, `ack`, `rpc.response`, and durable `job.assign` (job, persona, brain and vision config, briefing, credentials, repro plan), `job.stop` (graceful, grace period), `agent.command` (pause/resume/wipe/reset/update), `vision.update`.
- **Resume:** each side persists unacked durable frames. On reconnect, `hello.resume.last_control_seq` and `welcome.last_agent_seq` say where to restart. Receivers drop seqs they have already processed, and records are upserted by id. While control is unreachable, the agent keeps working and buffers to disk.
- **Heartbeat:** every 15 s; 3 missed = offline.

## Dashboard API

The route table `API_ROUTES` in `shared/src/api.ts` drives control's handlers, the dashboard client and `packages/shared/openapi.json`. All routes are under `/api/v1`. They cover auth and tokens, projects/personas/credentials/settings, runs/jobs/sessions/steps, agents, map (snapshot, screen detail, observations, corrections, uncertain pairs, recompute), findings, usage (records + chart summary), blobs, and the SSE live feed (`LiveEvent`).

## Fixtures

`packages/shared/fixtures/taskboard/` is a synthetic dataset of a made-up task-tracker app: 3 runs, ~160 steps, 15 screens, 6 flows, 3 findings (filed, confirmed, suspect), corrections, uncertain pairs, claims and usage. The placeholder PNGs (`fixtures/blobs/`) are generated rectangles with labels. `pnpm gen` regenerates the fixtures deterministically, and tests validate every file against the schemas and check that references between files resolve.
