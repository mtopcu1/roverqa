# Rover MCP server: implementation plan

Bite-sized tasks to build the [Rover MCP server spec](../../specs/mcp-server.md) (v2). For contributors and coding agents. Each task names its files, the test to write first, what it depends on and which existing code it reuses.

> [!NOTE]
> Status: **Deferred: draft input for after the Rave and VADE specs; not scheduled.** Start no task until the spec's [conditions](../../specs/mcp-server.md#what-has-to-be-true-before-building) hold; T7, T21, T22 and T23 then follow the Rave and VADE contracts. The persona tasks (T8–T10, T24, T25) and the host group (T32–T37) are unaffected by that rework. Tasks marked **Waits for Q1** (or another number) depend on that [open question](../../specs/mcp-server.md#open-questions); the plan builds the proposed default and the task changes only if the answer differs. The cost guard ([Q3](../../specs/mcp-server.md#cost-guard-later)) is **not** in this plan.

## How to work this plan

1. Take the lowest-numbered task whose dependencies are merged. Phase 2 starts only after T31.
2. Write the test first and watch it fail for the right reason.
3. Make it pass with the smallest change; run the package's tests and `pnpm typecheck` at the repo root.
4. One task, one PR, titled as the task says (Conventional Commits).
5. Regenerate generated docs when a task changes routes, settings or env vars (`pnpm docs:gen`).

## Order

```mermaid
flowchart TD
  subgraph Control["Control and shared"]
    T1["T1 scopes in shared"] --> T2["T2 scopes in control"]
    T2 --> T4["T4 rate limits"]
    T3["T3 mcp settings"] --> T4
    T2 --> T5["T5 MCP start checks"]
    T3 --> T5
    T6["T6 run_id filter"]
    T7["T7 verify_fix"]
    T2 --> T8["T8 persona last editor"]
    T9["T9 persona on jobs"]
    T10["T10 persona suggest"]
  end
  subgraph Package["roverqa-mcp package"]
    T11["T11 scaffold"] --> T12["T12 control client"]
    T12 --> T13["T13 output shaping"]
    T12 --> T14["T14 errors"]
    T13 --> T15["T15 registry"]
    T14 --> T15
    T15 --> T16["T16 whoami, projects"]
    T16 --> T17["T17 usage block"]
    T17 --> T18["T18 rover_start"]
    T18 --> T19["T19 elicitation"]
    T16 --> T20["T20 rover_run, rover_stop"]
    T16 --> T21["T21 rover_findings"]
    T21 --> T22["T22 rover_verify_fix"]
    T16 --> T23["T23 rover_map"]
    T16 --> T24["T24 rover_personas"]
    T24 --> T25["T25 persona prompt"]
  end
  T5 --> T18
  T6 --> T21
  T7 --> T22
  T8 --> T24
  T10 --> T24
  T19 --> T26["T26 stdio bin"]
  T20 --> T26
  T22 --> T26
  T23 --> T26
  T25 --> T26
  T26 --> T27["T27 /mcp route"]
  T26 --> T28["T28 control image"]
  T27 --> T29["T29 e2e"]
  T27 --> T30["T30 docs"]
  T26 --> T31["T31 npm release"]
  T31 --> P2["Phase 2: T32 to T37 host group"]
```

T1, T3, T6, T7, T9, T10 and T11 have no dependencies and can run in parallel.

## Overview

One row per task. Phase 1 is the core; phase 2 is the host group.

| Task | Phase | Area | PR title | Depends on | Waits for |
|---|---|---|---|---|---|
| T1 | 1 | shared | `feat(shared): read, run and personas token scopes, a minimum scope per route` | — | Q4 |
| T2 | 1 | control | `feat(control): API tokens with read, run and personas scopes` | T1 | Q4 |
| T3 | 1 | shared, control | `feat(control): MCP settings with agent, timeout and rate limits` | — | — |
| T4 | 1 | control | `feat(control): per-token rate limits` | T2, T3 | — |
| T5 | 1 | shared, control | `feat(control): runs remember their token and follow the MCP limits` | T2, T3 | — |
| T6 | 1 | control | `feat(control): filter findings by run` | — | — |
| T7 | 1 | shared, control | `feat(control): re-check a finding after a fix` | — | Q1 |
| T8 | 1 | shared, control, dashboard | `feat(control): personas show who last edited them` | T2 | Q5 |
| T9 | 1 | shared, control | `feat(control): jobs keep the persona's name and revision` | — | — |
| T10 | 1 | shared, control | `feat(control): draft a persona from a description` | — | Q7 |
| T11 | 1 | mcp | `build(mcp): new roverqa-mcp package` | — | Q9 (licence), Q12 |
| T12 | 1 | mcp | `feat(mcp): typed control client` | T11 | — |
| T13 | 1 | mcp | `feat(mcp): small, redacted tool outputs` | T12 | — |
| T14 | 1 | mcp | `feat(mcp): tool errors and input_required results` | T12 | — |
| T15 | 1 | mcp | `feat(mcp): tool registry with scopes, toolsets and a size check` | T13, T14 | — |
| T16 | 1 | mcp | `feat(mcp): rover_whoami and rover_projects` | T15 | Q6 |
| T17 | 1 | mcp | `feat(mcp): usage estimate and warnings` | T16 | — |
| T18 | 1 | mcp | `feat(mcp): rover_start with fleet lines` | T5, T16, T17 | Q2 |
| T19 | 1 | mcp | `feat(mcp): ask for personas and agents with an elicitation form` | T18 | — |
| T20 | 1 | mcp | `feat(mcp): rover_run and rover_stop` | T16 | Q11 |
| T21 | 1 | mcp | `feat(mcp): rover_findings` | T6, T16 | — |
| T22 | 1 | mcp | `feat(mcp): rover_verify_fix` | T7, T17, T21 | Q1 |
| T23 | 1 | mcp | `feat(mcp): rover_map` | T16 | — |
| T24 | 1 | mcp | `feat(mcp): rover_personas` | T8, T10, T16 | Q5, Q7 |
| T25 | 1 | mcp | `feat(mcp): write a persona prompt` | T24 | — |
| T26 | 1 | mcp | `feat(mcp): stdio server for MCP clients` | T19, T20, T22, T23, T25 | — |
| T27 | 1 | control | `feat(control): MCP over streamable HTTP` | T26 | Q10 |
| T28 | 1 | deploy | `build(deploy): control image ships the MCP server` | T26 | — |
| T29 | 1 | e2e | `test(e2e): MCP session against the e2e stack` | T27 | — |
| T30 | 1 | docs | `docs(docs): connect a coding agent to Rover` | T26, T27 | Q12 |
| T31 | 1 | ci | `ci: publish roverqa-mcp to npm` | T26 | Q9 |
| T32 | 2 | shared, control, host | `feat(control): hosts token scope and host clock offset` | T2 | — |
| T33 | 2 | mcp | `feat(mcp): rover_host_preflight` | T31 | — |
| T34 | 2 | mcp | `feat(mcp): rover_host_join` | T32, T31 | — |
| T35 | 2 | mcp | `feat(mcp): rover_host_status` | T34 | — |
| T36 | 2 | mcp | `feat(mcp): set up a Rover host prompt` | T33, T35 | — |
| T37 | 2 | docs | `docs(docs): add your machine as a host from a coding agent` | T36 | — |

## Control and shared

### T1: token scopes in shared

| Files | Change |
|---|---|
| `packages/shared/src/api.ts` | `ApiToken` and `CreateTokenRequest`: `scope` stays (`api`, `agent`, or `scoped`), new `scopes: ('read' \| 'run' \| 'personas')[]` for `scoped`. `ApiRoute` gets `scope?: 'read' \| 'run' \| 'personas' \| 'api'` (missing = `api`). `read` on the GET routes the tools use (including `getUsageCaps`, `getUsageSummary`, `listRunMetrics`, `listPersonaStats`, `listAppInstances`); `run` on `startRun`, `stopRun`, `findingAction`; `personas` on `putPersona`, `deletePersona`. |
| `packages/shared/openapi.json` | Regenerated (`packages/shared/scripts/gen-openapi.ts`). |
| `packages/shared/test/api-scopes.test.ts` | New. |

Test first:

- Every route the spec's tool table names has the scope the spec gives it.
- Every route without `scope` is `api`.
- No `agent-transport` route has a scoped scope.
- A `scoped` token without `scopes` fails the schema.

Reuses: `API_ROUTES`, `named()`, the openapi generator.

### T2: scopes in control

| Files | Change |
|---|---|
| `packages/control/migrations/0033_token_scopes.sql` | New. Rebuild `api_tokens` with `CHECK (scope IN ('api', 'agent', 'scoped'))` and a `scopes_json` column (SQLite can't alter a CHECK). |
| `packages/control/src/auth.ts` | `createToken` takes `scopes`; secret prefix `rqs_`. `verifyToken` returns the scopes. |
| `packages/control/src/http/app.ts` | `checkCaller` uses the route's `scope`: `api` accepts `api`; `run` and `personas` accept `api` or a token holding that scope; `read` accepts `api` or any scoped token. Too small a scope answers `403 forbidden`, `details.needs`. |
| `packages/control/test/token-scopes.test.ts` | New. |

Test first:

- A `["read"]` token gets `200` on `listFindings` and `403` on `startRun`, `putPersona`, `putSecret`, `createToken`.
- A `["run"]` token gets `201` on `startRun` and `403` on `putPersona`.
- A `["personas"]` token gets `200` on `putPersona` and `403` on `startRun`.
- An `api` token still works everywhere it did; an `agent` token is still refused outside the agent transport.
- Migration: existing `api` and `agent` rows survive.

Reuses: `AuthService`, `ControlError('forbidden')`, `packages/control/test/agent-scope.test.ts` as the model, `testControl()` from `test/helpers/control.ts`.

### T3: `mcp` settings

| Files | Change |
|---|---|
| `packages/shared/src/model/settings.ts` (`Settings`) | `mcp: { enabled: false, max_agents_per_run: 2, max_timeout_minutes: 60, starts_per_hour: 6, active_runs_per_token: 1, reads_per_minute: 120 }`. No budget fields. |
| `packages/control/src/settings.ts` | Defaults, partial update. |
| `packages/shared/src/api.ts` (`getMe`), `packages/control/src/http/handlers.ts` | For a scoped token, `Me` adds `token: {id, name, scopes}` and `mcp_limits`, so `rover_whoami` needs no settings access. |
| `docs/reference/settings.md` | `pnpm docs:gen` regenerates the settings table. |
| `packages/control/test/settings-mcp.test.ts` | New. |

Test first:

- Defaults as above.
- `PATCH /settings` with `{ "mcp": { "max_agents_per_run": 4 } }` keeps the other fields.
- `GET /auth/me` with a `read` token returns its scopes and the limits; a `read` token still gets `403` on `GET /settings`.

Reuses: the settings deep-merge in `PATCH /settings`.

### T4: per-token rate limits

| Files | Change |
|---|---|
| `packages/shared/src/api.ts` | `ApiError.code` gains `rate_limited`. |
| `packages/control/src/util/errors.ts` | `rate_limited` → `429`, `retry_after_s` in `details`, `retry-after` header. |
| `packages/control/src/http/rate-limit.ts` | New. Token bucket per token id: reads per minute; starts per hour (`startRun`, `findingAction` with `verify_fix`, `suggestPersona`). Session callers and `api` tokens are not limited. |
| `packages/control/src/http/app.ts` | Mount after auth. |
| `packages/control/test/rate-limit.test.ts` | New. |

Test first:

- With a fake clock, the 7th start in an hour from one `run` token answers `429` with `retry_after_s`.
- Another token is not affected.
- The limit resets after the hour.

Reuses: the injected `now()` clock the services use, `requestLog` caller ids, `mcp` settings from T3.

### T5: MCP start checks

| Files | Change |
|---|---|
| `packages/shared/src/model/runs.ts` | `Run.started_by_token: id \| null`. |
| `packages/control/migrations/0034_run_started_by.sql` | New: `runs.started_by_token`. |
| `packages/control/src/runs/runs.ts` | For a scoped `run` caller: sum of `count` over fleet entries above `mcp.max_agents_per_run` → `bad_request`. Mission `timeout_minutes` null or above `max_timeout_minutes`, discovery end other than `duration` or longer than it → `bad_request`. One active run per token → `conflict` with the run id. `stopRun`: a scoped caller stops only its own runs (`403`). `api` callers and the dashboard are unchanged. |
| `packages/control/test/run-mcp-limits.test.ts` | New. |

Test first:

- Two lines of 1 agent pass; one line of 3 answers `bad_request` naming `max_agents_per_run`.
- A second start while the first run is active answers `conflict` with the first run's id.
- A `run` token can't stop a run another token started.
- An `api` token can start 4 agents with no timeout, as today.

Reuses: `Runs.startRun`, `stopRun`, `FleetEntry`, `MissionMode`, `DiscoveryMode`.

### T6: findings of one run

| Files | Change |
|---|---|
| `packages/shared/src/api.ts` | `listFindings` query: `run_id` (optional). |
| `packages/control/src/findings/findings.ts` | Filter by reported session → job → run. |
| `packages/control/test/findings-list-queries.test.ts` | Extend. |

Test first:

- Two runs, one finding each: `?run_id=` returns one.
- Paging and `status` still apply.

Reuses: the existing list query and its indexes (`0026_history_indexes.sql`).

### T7: `verify_fix`

**Waits for Q1.** Proposed shape: no new status; a `fix_check` record on the finding.

| Files | Change |
|---|---|
| `packages/shared/src/model/findings.ts` | `FindingUserAction` gains `verify_fix`, allowed from `confirmed`, `filed`. `Finding.fix_check: { state: 'queued' \| 'running' \| 'fixed' \| 'still_broken' \| 'inconclusive', build_id, requested_at, ended_at, attempts: ReproAttempt ids } \| null`. |
| `packages/shared/src/api.ts` | `FindingActionRequest`: `build_id`, `attempts` for `verify_fix`. No `limits`. |
| `packages/control/migrations/0035_fix_check.sql` | New: `findings.fix_check_json`. |
| `packages/control/src/findings/findings.ts` | `action('verify_fix')`: sets `fix_check.state = 'queued'`, keeps the status, adds a history event. |
| `packages/control/src/findings/flow.ts` | Queue repro jobs on the direct path (`purpose: 'confirm'` on the wire, so older agents accept it); on the verdict, set `fixed` (no attempt reproduced, at least `repro_confirm_min` reached the trigger), `still_broken` (`repro_confirm_min` reproduced) or `inconclusive`. |
| `packages/control/test/verify-fix.test.ts` | New. |

Test first:

- With the fake agent, a filed finding whose replays all answer `not_reproduced` ends `fix_check.state: fixed` and stays `filed`.
- Two `reproduced` → `still_broken`.
- Replays that never reach the trigger → `inconclusive`.
- `verify_fix` on a `suspect` answers `409` naming `confirmed, filed`.

Reuses: `FINDING_USER_ACTION_FROM`, `FindingsService.action`, `flow.onReproRequested`, `repro-plan.ts` (direct path), `replay-verdict.ts`, `test/fake-agent.ts`, `test/findings-flow.test.ts` as the model.

### T8: persona last editor

**Waits for Q5** (a `personas` token in v1).

| Files | Change |
|---|---|
| `packages/shared/src/config.ts` | `Persona.updated_at: Timestamp \| null`, `Persona.updated_by: { via: 'session' \| 'token', token_id: string \| null, token_name: string \| null } \| null` (both set by control, ignored in request bodies). Scoped-token callers: `system_prompt` at most 2,000 characters, at most 20 `hints` of 200. |
| `packages/shared/src/api.ts` | `putPersona` query: `if_updated_at` (optional). |
| `packages/control/src/http/handlers.ts` (`putPersona`, `deletePersona`) | Set `updated_at` and `updated_by` from the caller; `409` when the stored `updated_at` is newer than `if_updated_at`; a project history event per save and delete with the editor. |
| `packages/dashboard/src/pages/Personas.tsx` | "Last edited by token `<name>`" on the card and in the edit sheet; nothing for session edits. |
| `packages/dashboard/e2e/responsive.spec.ts` | `/personas` is already in `PAGES`; keep it green at 390 px and 768 px. |
| `packages/control/test/persona-editor.test.ts` | New. |

Test first:

- A save with a `personas` token records its id and name; a dashboard save records `via: session`.
- A save with an older `if_updated_at` answers `409`.
- A 2,001-character prompt from a token answers `400`; the same from the dashboard passes.
- The history shows one event per save.

Reuses: `Persona`, `checkCaller`'s caller identity, the project history events, the Personas page.

### T9: persona on jobs

| Files | Change |
|---|---|
| `packages/shared/src/model/runs.ts` | `Job.persona_name: string \| null`, `Job.persona_rev: string \| null` (a short hash of the persona as it ran). |
| `packages/control/migrations/0036_job_persona.sql` | New: two columns. |
| `packages/control/src/runs/dispatcher.ts` | Fill both at assignment. |
| `packages/control/src/findings/findings.ts` | A finding's persona name comes from its job when the persona is gone. |
| `packages/control/test/job-persona.test.ts` | New. |

Test first:

- Edit a persona after its job ran: the old job keeps the old `persona_rev`.
- Delete the persona: its findings still show its name.

Reuses: the dispatcher's assignment step, `PersonaStats` (unchanged: counts by `persona_id`).

### T10: persona suggest

**Waits for Q7** (brain call or template).

| Files | Change |
|---|---|
| `packages/shared/src/api.ts` | `POST /projects/{project_id}/personas/suggest` (`suggestPersona`, scope `read`): body `{description, based_on?}`, response `{draft: Persona without id, notes: string[]}`. |
| `packages/control/src/projects/suggest-persona.ts` | New. One brain call with a fixed system prompt and the cast as examples; the answer is parsed with `Persona.omit({id})`; usage recorded like other brain calls. |
| `packages/control/test/suggest-persona.test.ts` | New. |

Test first:

- With a fake brain, a description returns a draft that passes the `Persona` schema and saves nothing.
- A brain answer that fails the schema answers `502` with a plain message, not a half persona.
- A usage record is written.

Reuses: control's brain check setup (the `claude` CLI on control), `DEFAULT_PERSONAS` in `projects/default-personas.ts` as examples, `persona-presets.ts`.

## The `roverqa-mcp` package

### T11: package scaffold

| Files | Change |
|---|---|
| `packages/mcp/package.json` | New. Name `roverqa-mcp` (per Q12), bin `roverqa-mcp`, deps `@roverqa/shared`, `@modelcontextprotocol/sdk` (same range as `packages/agent`), `zod`. |
| `packages/mcp/tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts` | Copied from `packages/host`. |
| `packages/mcp/bin/roverqa-mcp.mjs` | New, as `packages/host/bin/roverqa-host.mjs`. |
| `packages/mcp/src/index.ts` | `createRoverMcpServer(client, options)` returns an `McpServer` with no tools yet. |
| `packages/mcp/README.md` | Two lines and a link to the user doc. |
| `knip.jsonc`, `release-please-config.json` | Add the package. |
| `packages/mcp/test/server.test.ts` | New. |

Test first: `createRoverMcpServer` connects to an in-memory client transport and `tools/list` returns `[]`.

Reuses: the host package layout, the SDK's `InMemoryTransport`.

### T12: typed control client

| Files | Change |
|---|---|
| `packages/mcp/src/control-client.ts` | New. `call(operationId, { params, query, body })` built from `API_ROUTES`: path, method, response parsing with the route's zod schema. Token from config, `authorization: Bearer`. Timeouts (10 s), one retry on network errors for GETs only. |
| `packages/mcp/test/control-client.test.ts` | New. |

Test first:

- With a fake `fetch`, `call('getFinding', …)` hits `GET /api/v1/findings/fnd_…`, sends the token, parses the body.
- A `409` body becomes a typed error with `code`, `message`, `request_id`.
- The token never appears in a thrown error's message.

Reuses: `API_ROUTES` and its schemas, the shared fixtures (`packages/shared/fixtures`).

### T13: output shaping

| Files | Change |
|---|---|
| `packages/mcp/src/shape.ts` | New. `trim(text, n)`, `dashboardUrl(kind, id)`, `blobUrl(sha)`, `page(items, cursor)`, `untrusted` schema marker, `personaStyle(act_granularity)`. |
| `packages/mcp/src/redact.ts` | New. Replaces Rover token shapes and the caller's own token with `[redacted]`; refuses raw 64-hex hashes outside URLs. An allow-list entry for `rover_host_join`'s command only (phase 2). |
| `packages/mcp/test/safety.test.ts` | New. |

Test first:

- Every tool output schema (the test walks the registry once tools exist) has no field named like `secret`, `value`, `token` except `token.id`, `token.name`, `token.scopes`.
- A fixture finding with a 40 KB repro path shapes to under 8 KB.
- A token string inside a finding title or a persona prompt comes out redacted.

Reuses: the idea and the regexes of `assertTextOnly` in `packages/agent/src/mcp/server.ts`; `public_url` from `GET /health` or config.

### T14: errors and non-error results

| Files | Change |
|---|---|
| `packages/mcp/src/errors.ts` | New. Maps control codes and network errors to the spec's tool error codes and hints. |
| `packages/mcp/src/results.ts` | New. `inputRequired({missing, ask_user, choices})`, `cancelledByUser()`, `planned(plan, usage)`: `isError: false` results with `status`. |
| `packages/mcp/test/errors.test.ts` | New. |

Test first:

- One case per row of the spec's error table, `retry_after_s` carried from a `429`, `request_id` carried into `details`.
- `scope_missing` names the scope from control's `details.needs`.
- `input_required` is never `isError`.

### T15: tool registry

| Files | Change |
|---|---|
| `packages/mcp/src/tools/registry.ts` | New. `defineTool({ name, group, description, input, output, actions: { name: scope }, annotations, run })`. Input is a zod discriminated union on `action`, `mode` or `what`. At `tools/list`: drop tools the token can't call, cut the action enum to allowed actions, drop groups not in `--toolsets`. Registers with `structuredContent` + a text summary. |
| `packages/mcp/src/toolsets.ts` | New. Parses `--toolsets` and the `toolsets` query; default `core`; unknown names refused at start. |
| `packages/mcp/test/tool-visibility.test.ts` | New. |
| `packages/mcp/test/tool-budget.test.ts` | New. |

Test first (with stub tools named as the spec's list):

- `tools/list` for `read`, `run`, `personas`, `hosts` and `api` tokens matches the spec's [visibility table](../../specs/mcp-server.md#which-tools-a-token-sees), actions included.
- `core` has at most 10 tools.
- Serialized `tools/list` with every scope stays under 16 KB for `core`; each description under 500 characters.
- `host` tools appear only with `--toolsets core,host`.

Reuses: the SDK's `McpServer.registerTool`; T13's markers.

### T16: whoami and projects

**Waits for Q6** (default persona).

| Files | Change |
|---|---|
| `packages/mcp/src/tools/account.ts` | `rover_whoami`, `rover_projects` (list; one project with `project_id`). |
| `packages/mcp/test/tools-account.test.ts` | New. |

Test first:

- A fake control returns a `run` token and two projects.
- The list returns ids, names, target URLs (from `target.instances[].url` or `target.ready.url`) and the cast size.
- With `project_id`: the default persona (first persona), the cast with taglines, app instance count.
- `rover_whoami` shows scopes, toolsets and the `mcp` limits, and warns on an `api` token.

Reuses: `getMe`, `getHealth`, `listProjects`, `getProject`, `listAppInstances`; `TargetApp` and `DEFAULT_APP_INSTANCE_ID` from `packages/shared/src/config.ts`.

### T17: usage block

| Files | Change |
|---|---|
| `packages/mcp/src/usage.ts` | New. `estimate(project, agentMinutes)` from `listRunMetrics` of the last 5 runs (vision calls per agent-minute), else `unknown`. `picture()` from `getUsageCaps` and `getUsageSummary` (`forecast`). `warnings(estimate, picture, settings)` with the spec's codes and thresholds. |
| `packages/mcp/test/usage.test.ts` | New. |

Test first:

- No history → `vision_calls: "unknown"` and `no_history`.
- An estimate of 40 % of a day cap's remainder → `large_share_of_day_cap` with "about 40 %".
- 7-day at 85 % of the pause cap → `account_near_weekly`.
- Cap state `paused` → `fleet_paused`; a set run cap → `run_cap_applies`.
- No warning when nothing applies.

Reuses: `UsageCapState`, `UsageSummary.forecast`, `RunMetrics`, `UsageCaps` (all in `packages/shared`).

### T18: `rover_start`

**Waits for Q2** (start by URL).

| Files | Change |
|---|---|
| `packages/mcp/src/tools/start.ts` | New. Union on `mode`. `runs` → one `FleetEntry` per line; `"default"` → the first persona, 1 agent; missing `runs` or `agents` → `input_required` with the cast (name, tagline, habits, style), the default and the limits. `file_issues: false`. `queue` from `listHosts` free slots and `listAppInstances`. `dry_run` returns `planned`. |
| `packages/mcp/test/tools-start.test.ts` | New. |

Test first:

- A mission with a goal and no `runs` returns `input_required`, makes no `POST`, and lists every persona with its tagline and habits.
- `runs: "default"` sends one entry, `count: 1`, the first persona.
- Two lines send two entries.
- 3 agents in total with the default limit returns `bad_request` before any `POST`.
- 2 agents and 1 free slot: `queue.waiting: 1` and a reason.
- `dry_run` makes no `POST` and returns the plan and `usage`.

Reuses: `MissionMode`, `DiscoveryMode`, `FleetEntry`; routes `startRun`, `getProject`, `listPersonaStats`, `listHosts`, `listAppInstances`; T17.

### T19: elicitation

| Files | Change |
|---|---|
| `packages/mcp/src/tools/start-elicit.ts` | New. When the client declared the `elicitation` capability and `runs` is missing: `elicitation/create` with a flat form. One boolean per persona titled "name · tagline", one integer per persona for agents, the limit in the message. Accept → lines; decline or cancel → `cancelled_by_user`. Clients without the capability get T18's `input_required`. |
| `packages/mcp/test/tools-start-elicit.test.ts` | New. |

Test first:

- A client with elicitation that accepts two personas at 1 agent starts a run with two lines.
- Decline returns `cancelled_by_user` and makes no `POST`.
- An answer over the limit is asked again once, then returns `bad_request`.
- A client without the capability gets `input_required`.

Reuses: the SDK's `server.elicitInput`; T18.

### T20: `rover_run` and `rover_stop`

**Waits for Q11** (progress notifications).

| Files | Change |
|---|---|
| `packages/mcp/src/tools/run.ts` | New. Status from `getRun` + `getRunMetrics` + usage so far (T17). `wait: true`: opens the project's SSE stream, filters `run.updated`, `job.updated`, `finding.updated`, `usage.cap` for the id, returns on a change, an end state or `max_wait_seconds`; polls every 5 s when SSE fails. `finding_id` reads or waits on `fix_check`. `rover_stop` with `stopRun`. |
| `packages/mcp/src/sse.ts` | New. Small SSE reader over `fetch`. |
| `packages/mcp/test/tools-run.test.ts` | New. |

Test first:

- With a fake SSE stream, a `run.updated` to `completed` returns `done: true` before the limit.
- No events returns `changed: false` at the limit; the call never runs past 50 s.
- A dropped stream falls back to polling.
- `finding_id` with `fix_check.state: fixed` returns `done: true`.
- `rover_stop` maps control's `403` for another token's run.

Reuses: `LiveEvent` in `packages/shared/src/api.ts`, the `streamEvents` route, `RunMetrics`.

### T21: `rover_findings`

| Files | Change |
|---|---|
| `packages/mcp/src/tools/findings.ts` | New. List without `finding_id`, one finding with it. Status line from the pipeline; direct path from `repro_analysis.short_path`, else `repro_path`; evidence as URLs; persona name from the job. |
| `packages/mcp/test/tools-findings.test.ts` | New. |

Test first:

- The list defaults to `confirmed` and `filed`; `run_id` passes through.
- A finding with a direct path shows it first.
- `include: ["attempts"]` adds attempts and nothing else.
- A cause-not-found finding says so in plain words.

Reuses: `statusLine` in `packages/shared/src/pipeline.ts`, `evidence-steps.ts`, `getFinding`, `listFindings`, `getPipeline`, `getFindingReproPdf` (URL only).

### T22: `rover_verify_fix`

**Waits for Q1.**

| Files | Change |
|---|---|
| `packages/mcp/src/tools/verify-fix.ts` | New. `findingAction` with `verify_fix`, `build_id`, `attempts`; `usage` from T17; `dry_run` returns `planned`. |
| `packages/mcp/test/tools-verify.test.ts` | New. |

Test first:

- A `suspect` answers the `conflict` hint naming `confirmed, filed`.
- A `filed` finding returns `fix_check.state: queued` and a `usage` block.
- `dry_run` makes no `POST`.

Reuses: T7's action, T14's mapping.

### T23: `rover_map`

| Files | Change |
|---|---|
| `packages/mcp/src/tools/map.ts` | New. Union on `what`: `screens`, `flows`, `screen`. Filters and pages the `getMap` response in the MCP server. |
| `packages/mcp/test/tools-map.test.ts` | New. |

Test first:

- A 300-screen fixture map pages 50 at a time with a stable cursor.
- `area` and `query` filter.
- Flows list screen names in order.
- `what: "screen"` trims the description to 1,500 characters and lists open findings.

Reuses: `getMap`, `getScreen`, `Screen`, `Flow`, `Transition`. If `getMap` is too slow on large maps, a follow-up adds paging to the route; not in this plan.

### T24: `rover_personas`

**Waits for Q5 and Q7.**

| Files | Change |
|---|---|
| `packages/mcp/src/tools/personas.ts` | New. Union on `action`. `list`: the cast with tagline, habits, viewport, style, stats, last editor. `get`: the whole persona. `suggest`: T10's route. `save`: read, merge, `putPersona` with `if_updated_at`; returns `changed[]`. `delete`: `deletePersona`, returns `findings_kept`. Persona text marked untrusted. |
| `packages/mcp/test/tools-personas.test.ts` | New. |

Test first:

- `list` joins `persona-stats` by id and shows `style: "Adversarial"` for `fine`.
- `get` returns the full prompt; `list` trims it.
- `save` with only `hints` keeps every other field.
- `save` on a persona changed since `if_updated_at` returns `conflict`.
- A `run` token doesn't see `save` or `delete` (T15), and control's `403` maps to `scope_missing` naming `personas`.
- `suggest` saves nothing (no `PUT`).

Reuses: `Persona`, `PersonaStats`, routes `getProject`, `listPersonaStats`, `putPersona`, `deletePersona`, `suggestPersona`.

### T25: write a persona prompt

| Files | Change |
|---|---|
| `packages/mcp/src/prompts/write-persona.ts` | New. MCP prompt `rover_write_persona` (`project_id`, `description`): the steps from the spec's [prompts table](../../specs/mcp-server.md#prompts). |
| `packages/mcp/test/prompts.test.ts` | New. |

Test first:

- `prompts/list` shows `rover_write_persona` with its two arguments, in `core`.
- `prompts/get` fills the description in and names `rover_personas` actions in order.
- No prompt text is taken from app or model text.

Reuses: the SDK's `registerPrompt`.

### T26: stdio server

| Files | Change |
|---|---|
| `packages/mcp/src/cli.ts` | New. Reads `ROVERQA_URL`, `ROVERQA_API_TOKEN`, `--toolsets`; refuses to start without a token or with an `agent` token (checked with `getMe`); reads the token's scopes once; logs to stderr only; `StdioServerTransport`. |
| `packages/mcp/test/protocol.test.ts` | New. |

Test first:

- The SDK's `Client` with `StdioClientTransport` spawns the bin against a control from `serverControl()` and lists the 9 core tools with their annotations for an `api` token, and 6 for a `read` token.
- `rover_projects` returns the fixture project.
- Nothing is written to stdout outside JSON-RPC.

Reuses: `serverControl()` in `packages/control/test/helpers/control.ts`, `packages/agent/test/mcp.test.ts` as the model.

## Remote, e2e, docs, release

### T27: `/mcp` in control

**Waits for Q10** (OAuth).

| Files | Change |
|---|---|
| `packages/control/package.json` | Depend on `roverqa-mcp` (workspace). |
| `packages/control/src/http/mcp.ts` | New. `POST /mcp` with the SDK's `StreamableHTTPServerTransport` in stateless mode (`sessionIdGenerator: undefined`, JSON responses). `404` when `mcp.enabled` is false. Bearer only; `Origin` absent or equal to `public_url`. `toolsets` query, `host` refused. No elicitation. Tools call control through a loopback `ControlClient` with the caller's token. |
| `packages/control/src/http/app.ts` | Mount before the SPA fallback; the CSRF guard skips `/mcp` because it takes no cookies. |
| `packages/control/test/mcp-route.test.ts` | New. |

Test first:

- `404` while disabled; `401` without a token; a session cookie alone is `401`; a foreign `Origin` is `403`.
- An SDK client over `StreamableHTTPClientTransport` lists tools per scope and reads a finding.
- `rover_start` without `runs` returns `input_required` (no elicitation here).
- `?toolsets=core,host` answers `400`.
- The request log shows `token:<id>`.

Reuses: `requestLog`, `BODY_LIMITS`, `csrfGuard`, `checkCaller`.

### T28: control image

| Files | Change |
|---|---|
| `deploy/control.Dockerfile` | Copy the built `packages/mcp` and link `roverqa-mcp` on `PATH`. |
| `e2e/` or CI image test | `docker run --rm <IMAGE> roverqa-mcp --version` prints the version. |

Reuses: the existing multi-stage build.

### T29: e2e

| Files | Change |
|---|---|
| `e2e/tests/mcp.spec.ts` | New. Over streamable HTTP against the e2e stack: create a `run` token, `rover_personas` list, `rover_start` without `runs` (expect `input_required`), then with two lines, `rover_run` with `wait` to the end, `rover_findings` for the run and one finding, `rover_verify_fix`, `rover_run` on the finding. |
| `e2e/scenario.json` | A scenario whose second replay round does not reproduce (the "fixed" build). |
| `e2e/docker-compose.e2e.yml` | `mcp.enabled: true` for the e2e stack only. |

Test first:

- The spec itself.
- It must fail on `main` with `404` on `/mcp`.

Reuses: `e2e/fake-brain`, `e2e/mock-vision`, `E2E_SLOT` ports.

### T30: docs

**Waits for Q12** (name).

| Files | Change |
|---|---|
| `docs/coding-agents.md` | New user doc: create a scoped token, add Rover to Claude Code (stdio), to any client (remote), pick personas, read the usage warnings, check it works, troubleshooting table. |
| `docs/reference/mcp.md` | New reference: tools, actions, inputs, outputs, errors, limits, prompts (moved from the spec once built). |
| `docs/reference/glossary.md` | **Rover for coding agents**, **Brain tools**, **Fleet line**, **Fix check**, **Toolset**. |
| `docs/settings.md` | Token scopes in "Get an API token". |
| `docs/personas.md` | "Last edited by" on the cards; personas over MCP. |
| `docs/index.md`, `docs/reference/api.md`, `docs/reference/commands.md` | Index rows; `pnpm docs:gen` for routes and env vars. |
| `docs/specs/mcp-server.md` | Status line: built, link to the reference. |

Check: `pnpm docs:lint`, `pnpm docs:gen:check`, `pnpm docs:review-dates`.

### T31: npm release

**Waits for Q9.**

| Files | Change |
|---|---|
| `packages/mcp/package.json` | Drop `private`, set `publishConfig.provenance`, `files`, licence per Q9. |
| `.github/workflows/release.yml` | Publish `roverqa-mcp` on a release-please release, with npm provenance (OIDC). |
| `release-please-config.json` | Package entry. |

Check: `npm pack --dry-run` in `packages/mcp` lists only `dist`, `bin`, `README.md`, `LICENSE`.

## Phase 2: host group

Starts after T31. Every tool here is off unless the server runs with `--toolsets core,host`, and none of them runs a command.

### T32: hosts scope and clock offset

| Files | Change |
|---|---|
| `packages/shared/src/api.ts` | Scoped tokens gain `hosts`; `createHost`, `getHost`, `createHostJoinToken` get scope `hosts`. |
| `packages/shared/src/host-protocol.ts` | `host.hello` carries the host's time; `Host.clock_offset_ms`. |
| `packages/control/src/hosts/hosts.ts` | Store the offset; `problem` "clock is N s off" with the OS's time sync fix above 30 s. |
| `packages/control/test/host-scope-clock.test.ts` | New. |

Test first:

- A `["hosts"]` token can create a host and get its join command, and gets `403` on `removeHost`, `revokeHost`, `updateHost`.
- A hello 60 s ahead of control's clock sets the clock problem; 5 s does not.

Reuses: `HostEnrollment`, `Host.problem`, the hub's hello handling.

### T33: `rover_host_preflight`

| Files | Change |
|---|---|
| `packages/mcp/src/host/preflight.ts` | New. The spec's checks through injected readers: `os`, `fs.statfs`, a Docker socket client (`GET /_ping`, `GET /info` only), a bind test, `fetch`. Each failure with a fix per OS. No `child_process` import. |
| `packages/mcp/test/host-preflight.test.ts` | New. |

Test first:

- With fakes: no Docker socket → `fail` with the install link for the OS; Docker 23 → upgrade link; 5 GB free → `warn` with the prune command.
- Control's public URL on `localhost` → `fail` naming `ROVERQA_PUBLIC_URL`.
- A `Date` header 60 s off → clock `fail`.
- A lint-style test fails if any file under `packages/mcp/src` imports `child_process` or writes files.

Reuses: the checks and fix wording in `packages/host/src/doctor.ts`.

### T34: `rover_host_join`

| Files | Change |
|---|---|
| `packages/mcp/src/host/join.ts` | New. `createHost` with name and max agents; returns `command`, `expires_at` and the secret warning; the redaction allow-list covers this field only. |
| `packages/mcp/test/host-join.test.ts` | New. |

Test first:

- The output holds control's command unchanged and a warning; the join token appears in no other field and in no log line.
- A `read` token doesn't see the tool; control's `403` maps to `scope_missing` naming `hosts`.

Reuses: `HostEnrollment`, T13's redaction.

### T35: `rover_host_status`

| Files | Change |
|---|---|
| `packages/mcp/src/host/status.ts` | New. Polls `getHost` (every 5 s, at most 50 s per call); returns when `online` and the doctor is green. Otherwise `problems[]`: `Host.problem`, the doctor's failed checks, `pending` for over 2 minutes (command not run or firewall), the clock offset. |
| `packages/mcp/test/host-status.test.ts` | New. |

Test first:

- `pending` → `online` within the wait returns `done: true`.
- `degraded` with "no agent image is set" returns that problem and its fix.
- `pending` for 3 minutes names the firewall and the "command not run" cases.

Reuses: `Host`, `HostDoctorReport`, `HostStatus`.

### T36: set up a Rover host prompt

| Files | Change |
|---|---|
| `packages/mcp/src/prompts/setup-host.ts` | New. MCP prompt `rover_setup_host` (`name`, `max_agents`), in the `host` group. Steps: preflight and fixes with the user's approval; join; the command shown and run with approval; status with `wait`; a smoke mission (1 agent, 5 minutes). |
| `packages/mcp/test/prompts.test.ts` | Extend. |

Test first:

- The prompt is listed only with `--toolsets core,host`.
- Its text tells the agent to show every command to the user before it runs.
- It names the tools in order.

Reuses: T25's prompt helpers.

### T37: host group docs

| Files | Change |
|---|---|
| `docs/coding-agents.md` | Section "Add this machine as a host": turn on the `host` toolset, run the prompt, what it will and won't do. |
| `docs/agent-hosts.md` | "Other ways to run agents": a row linking it. |
| `docs/reference/mcp.md` | The host tools and prompt. |

Check: `pnpm docs:lint`.

## What this plan reuses

| Existing code | Used by |
|---|---|
| `API_ROUTES`, zod schemas, `openapi.json` (`packages/shared/src/api.ts`) | T1, T12, every tool |
| `AuthService`, `checkCaller` (`packages/control/src/auth.ts`, `http/app.ts`) | T2, T8, T27 |
| `Runs.startRun`, `stopRun`, `FleetEntry` (`packages/control/src/runs/runs.ts`, `packages/shared/src/config.ts`) | T5, T18, T20 |
| Usage caps state, usage summary forecast, run metrics | T17 |
| `Persona`, `PersonaStats`, persona handlers, `default-personas.ts`, `persona-presets.ts` | T8, T9, T10, T24 |
| `FindingsService.action`, findings flow, `repro-plan.ts`, `replay-verdict.ts` | T7 |
| `FINDING_USER_ACTION_FROM` (`packages/shared/src/model/findings.ts`) | T7, T22 |
| `statusLine` (`packages/shared/src/pipeline.ts`) | T21 |
| `LiveEvent`, `streamEvents` | T20 |
| App instances, host slots (`listAppInstances`, `listHosts`) | T16, T18 |
| `HostEnrollment`, `Host.problem`, host doctor checks (`packages/host/src/doctor.ts`) | T32 to T35 |
| `@modelcontextprotocol/sdk`, `assertTextOnly` idea (`packages/agent/src/mcp/server.ts`) | T11, T13, T15, T19, T26, T27 |
| Test helpers: `testControl`, `serverControl`, `fake-agent.ts`, shared fixtures | T2 to T10, T26, T27 |
| e2e stack: fake brain, mock vision, slots | T29 |

## Troubleshooting

| Problem | Fix |
|---|---|
| `Generated docs are out of date` after T1, T3, T5, T8 | `pnpm docs:gen` and commit `docs/reference/*.md`. |
| `openapi.json` drift in CI | Run the shared openapi generator and commit the file. |
| Migration test fails on the token table rebuild | Copy the rows with their `scope` before dropping the old table; keep the foreign key from `agents.token_id`. |
| SDK client hangs in `protocol.test.ts` | Something wrote to stdout. Log to stderr only. |
| `tool-budget.test.ts` fails after adding a field | Shorten descriptions first; a new tool in `core` needs the maintainer's yes. |
| An elicitation test passes locally but the client shows no form | The client didn't declare `elicitation`; it gets `input_required`, which is expected. |
| `knip` reports the new package's exports | Add `packages/mcp` entry points to `knip.jsonc`. |
| `responsive.spec.ts` fails after T8 | The "Last edited by" line overflows at 390 px: let it wrap, don't loosen the spec. |
