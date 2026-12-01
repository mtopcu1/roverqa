# Engine contract

Reference for contributors and coding agents. An **engine** is an optional, separate service that reads what agents did, raises leads, and plans and judges replays. This page lists the shapes control, agents and an engine exchange. It says nothing about how an engine works inside. Findings without an engine work as before: [findings.md](findings.md).

Code: `packages/shared/src/engine/`. Fixtures: `packages/shared/fixtures/engine/`. Engine routes as OpenAPI: `packages/shared/engine-openapi.json`.

## Who talks to whom

```mermaid
flowchart LR
  Agent -- "WS: action.fact, finding.suspect, rave.attempt" --> Control
  Control -- "WS: job.assign (+ rave)" --> Agent
  Control -- "HTTP: hello, health, facts, leads, plans, attempts, rounds, report" --> Engine
  Engine -. "HTTP: GET blobs by sha256" .-> Control
```

| From → to | Transport | What |
|---|---|---|
| Agent → control | Agent WebSocket, durable frames | `action.fact` per act, `finding.suspect` (with an optional `lead`), `rave.attempt` per replay attempt |
| Control → agent | Agent WebSocket | `job.assign` with an optional `rave` block: the plan and which strategy to run |
| Control → engine | HTTP, bearer token | Every engine route below. The engine never calls control back. |
| Engine → control | HTTP, like any API client | Reads frames from control's blob store by sha256 |

> [!NOTE]
> Every engine shape is lenient: unknown keys are dropped, so a newer peer can add fields. A change an older peer can't ignore bumps `ENGINE_CONTRACT_VERSION`.

## Action fact

One act and what the screen did after it (`ActionFact`, id `afc_…`). Sent as the durable `action.fact` frame, after the `step` frame of the same act. `step` frames are unchanged.

| Field | Meaning |
|---|---|
| `action` | Kind (`click`, `type`, `key`, `scroll`, `hover`, `drag`, `browser_back`, `wait` and others: `ACTION_KINDS`), the instruction, the target's content description, input. Typed secrets appear only as `{{cred:<NAME>}}`, each listed in `credential_refs`. |
| `located` | Where the target was found (center, rect), or null |
| `act_status` | `ok`, `not_located` or `failed`. `ok` needs an `after` frame and an `outcome`. |
| `before` / `after` | Frames as image refs |
| `timestamps` | `acted_at`, `first_reaction_at`, `settled_at`, in that order |
| `settle` | `settled`, `not_settled` or `no_reaction` (then `first_reaction_at` is null) |
| `outcome` | `exit`, `local`, `inert`, `hover_feedback`, `no_hover_feedback` |
| `measure` | `settle_ms`, `grace_ms`, `check_ms`: how this act was timed |
| `environment` | Viewport, app version, host load |
| `source` | `discovery` or `replay` (then `plan_id`) |

Discovery and replay fill the same fields the same way, so a replay measures exactly like discovery did.

## Lead

A possible bug an engine found in action facts (`Lead`, id `led_…`). It rides on the existing `finding.suspect` path: `SuspectReport.lead`, and `SuspectGate.facts` holds the facts that showed the effect in place of a live act.

| Field | Meaning |
|---|---|
| `fact_id`, `action` | The fact and the act it is about |
| `before` | Screen id and name, conditions that held |
| `expected` / `observed` | The effect expected, the effect seen, and one measurement (`metric`, `value`, `unit`) |
| `evidence` | Before and after frames, extra frames |
| `confidence` | `score` 0–1 and a `reason_code` |
| `oracle` | Which layer raised it, below |

| Oracle layer | Carries |
|---|---|
| `ruleset` | `rule_id` and the limit crossed |
| `app_vs_itself` | Match level (`same_state`, `same_screen`, `same_area`) and how often the app agreed with itself |
| `intuition` | The question asked about the frames |

## RAVE plan

How to verify one lead or suspect on a fresh app (`RavePlan`, id `rvp_…`). Every attempt starts from the same fresh app, one app per agent.

| Field | Meaning |
|---|---|
| `target` | Project, URL, reset, viewport, app version |
| `setup` | Steps before the path, e.g. signing in |
| `trigger` | The steps that show the bug (each `trigger: true`) and the screen they start on (`from_screen`) |
| `strategies` | Tried in the order below; `full_path` at most once |
| `conditions` | What an attempt checks after the trigger |
| `limits` | `deadline_at`, `max_host_load` |

| Strategy, in order | Path |
|---|---|
| `shortened_full_path` | The recorded path with detours cut |
| `shortest_visible_path` | The shortest path through the map |
| `brain_hypothesis` | A path from a stated hypothesis (needs `hypothesis`) |
| `full_path` | Everything recorded, last |

Each strategy has `attempts` and `confirm_min` (at most `attempts`).

| Condition | Checks |
|---|---|
| `before_after` | The act's outcome class, optionally in a region |
| `element_fact` | A property of an element (`visible`, `enabled`, `text`, `value`, `count`) against a value |
| `response_time` | `slow_response`, `no_reaction` or `first_click` timing, with the same `grace_ms` and `check_ms` as discovery |
| `visual_question` | A yes/no question about the frames. Only for `intuition` leads. |

The agent gets the plan in `job.assign` as `rave: { plan, strategy }` and reports each attempt as a durable `rave.attempt` frame.

## RAVE report

The verdict of one plan (`RaveReport`), with the round of attempts that decided it.

| Verdict | Reason code | Needs |
|---|---|---|
| `reproduced` | `confirmed` | At least `confirm_min` reproduced attempts in the round |
| `flaky` | `partial` | At least one, fewer than `confirm_min` |
| `not_reproduced` | `symptom_absent` | Every planned attempt reached the trigger and saw a condition not met |
| `inconclusive` | `path_broken`, `wrong_screen`, `job_lost`, `host_busy`, `deadline`, `app_unavailable`, `conflict`, `error` | Anything less |

> [!WARNING]
> A broken path or a lost job is never `not_reproduced`. The schema refuses such a report: an attempt that didn't reach the trigger is `inconclusive`, and so is a round with fewer attempts than planned.

| Field | Meaning |
|---|---|
| `winning_strategy` | Index and kind; set exactly for `reproduced` and `flaky` |
| `shortest_steps` | Setup, path and trigger that reproduce, from the fresh app |
| `round`, `attempts` | The deciding round and its attempts: reached trigger, outcome, conditions observed, evidence, host load |
| `hypotheses` | Every round that ran, in order |
| `evidence_plan` | Which path the issue shows, and its frames with captions |

## Service envelope

How control and an engine agree on a version, check health and report errors.

| Constant | Value |
|---|---|
| `ENGINE_CONTRACT_VERSION` | `1` |
| `SUPPORTED_ENGINE_CONTRACT_VERSIONS` | `[1]` |
| `ENGINE_API_PREFIX` | `/engine/v1` |
| `ENGINE_CONTRACT_HEADER` | `x-roverqa-engine-contract`, sent on every call after hello |

1. Control sends `EngineHello`: its version, its supported list, its release.
2. The engine answers `EngineHelloResponse`: the highest version both support (`negotiateEngineContract`), its own list, release and capabilities.
3. With no common version the engine answers `EngineError` `version_unsupported` with `supported_versions`, and control treats the engine as down.

`EngineHealth.status` is `ok`, `degraded` or `down`. Errors use the control API's error body, `{ error: { code, message, details?, request_id? } }`.

## Routes

| Method | Path | Body → answer |
|---|---|---|
| POST | `/engine/v1/hello` | `EngineHello` → `EngineHelloResponse` |
| GET | `/engine/v1/health` | → `EngineHealth` |
| POST | `/engine/v1/facts` | `IngestFactsRequest` (1–500 facts) → `IngestFactsResponse`. Re-sent ids count as duplicates, so a retry is safe. |
| GET | `/engine/v1/leads` | `project_id`, `cursor`, `limit` → `LeadPage` |
| POST | `/engine/v1/plans` | `CreatePlanRequest` → `RavePlan` (201) |
| POST | `/engine/v1/plans/{plan_id}/attempts` | `RaveAttempt` → `{ ok: true }` |
| POST | `/engine/v1/plans/{plan_id}/rounds` | `RoundEndedRequest` → `PlanNextStep`: run another strategy, or done with the report |
| GET | `/engine/v1/plans/{plan_id}/report` | → `RaveReport` |

A job that vanished ends its round with `job_end: lost`, which never counts as "not reproduced".

## Settings

`engine` in the control config, off by default:

```json
{
  "engine": {
    "enabled": true,
    "url": "<ENGINE_URL>",
    "token_ref": "secret:<SECRET_NAME>"
  }
}
```

- `<ENGINE_URL>`: the engine's base URL; routes live under `/engine/v1` on it.
- `<SECRET_NAME>`: the secret holding the bearer token. An enabled engine needs both.

Or set it in control's environment (`deploy/.env` in the compose stack), which replaces the config file's `engine`:

- `ROVERQA_ENGINE_URL`: the engine's base URL; set, it enables the engine.
- `ROVERQA_ENGINE_TOKEN_REF`: where its token is, `env:NAME` or `secret:NAME`. Default `env:ROVERQA_ENGINE_TOKEN`.

> [!NOTE]
> Control doesn't call the engine yet. Until it does, an enabled engine's health row is `warn` with "engine configured, transport pending", or `fail` while its token reference resolves to nothing (`checkEngine`). Control logs the same line at start.

| Engine | Health row (kind `engine`) |
|---|---|
| Disabled | No row: skipped, never failing |
| `ok` | ok |
| `degraded` | warn |
| `down`, no answer, or no common version | fail |

`engineHealthStatus` holds this mapping.

## Troubleshooting

| Error | Fix |
|---|---|
| `version_unsupported` from hello | Upgrade the older side until both lists share a version. |
| `an enabled engine needs url and token_ref` | Set both, or set `enabled: false`. |
| `engine-openapi.json is up to date` test fails | Run `pnpm gen:openapi` in `packages/shared` and commit both JSON files. |
| A report with `not_reproduced` is refused | An attempt didn't reach the trigger, or the round is short: the verdict is `inconclusive`. |
