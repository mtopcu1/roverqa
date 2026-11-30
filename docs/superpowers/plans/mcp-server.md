# Rover MCP server: implementation plan

Bite-sized tasks to build the [Rover MCP server spec](../../specs/mcp-server.md). For contributors and coding agents. Each task names its files, the test to write first, what it depends on and which existing code it reuses.

> [!NOTE]
> Status: **draft for review**, second revision, together with the spec. Tasks marked **Waits for Q1** (or another number) depend on that [open question](../../specs/mcp-server.md#open-questions); the plan builds the proposed default and the task changes only if the answer differs.

## How to work this plan

1. Phase 1 (T1 to T33) is the core. Phase 2 (T34 to T40) is the opt-in host group; start it only after T28 is merged.
2. Take the lowest-numbered task whose dependencies are merged.
3. Write the test first and watch it fail for the right reason.
4. Make it pass with the smallest change; run the package's tests and `pnpm typecheck` at the repo root.
5. One task, one PR, titled as the task says (Conventional Commits).
6. Regenerate generated docs when a task changes routes, settings or env vars (`pnpm docs:gen`).

## Order

```mermaid
flowchart TD
  subgraph C["Phase 1: control and shared"]
    T1["T1 scope sets"] --> T2["T2 scopes in control"]
    T2 --> T3["T3 rate limits"]
    T4["T4 mcp settings"] --> T3
    T2 --> T5["T5 run limits"]
    T4 --> T5
    T5 --> T8["T8 start dry_run"]
    T6["T6 run_id filter"]
    T7["T7 verify_fix"]
    T2 --> T9["T9 persona last editor"]
    T10["T10 job persona copy"]
    T11["T11 suggest route"]
  end
  subgraph M["Phase 1: @roverqa/mcp"]
    T12["T12 scaffold"] --> T13["T13 client"]
    T13 --> T14["T14 shaping"]
    T13 --> T15["T15 errors"]
    T14 --> T16["T16 registry, scopes,<br/>toolsets"]
    T15 --> T16
    T16 --> T17["T17 whoami, projects"]
    T17 --> T18["T18 rover_start"]
    T18 --> T19["T19 input_required"]
    T19 --> T20["T20 elicitation"]
    T17 --> T21["T21 rover_run, rover_stop"]
    T17 --> T22["T22 rover_findings"]
    T22 --> T23["T23 rover_verify_fix"]
    T17 --> T24["T24 rover_map"]
    T17 --> T25["T25 personas: read"]
    T25 --> T26["T26 personas: write"]
    T26 --> T27["T27 write_persona prompt"]
  end
  T8 --> T18
  T6 --> T22
  T7 --> T23
  T9 --> T26
  T10 --> T26
  T11 --> T25
  T20 --> T28["T28 stdio bin"]
  T21 --> T28
  T23 --> T28
  T24 --> T28
  T27 --> T28
  T28 --> T29["T29 /mcp route"]
  T28 --> T30["T30 control image"]
  T29 --> T31["T31 e2e"]
  T29 --> T32["T32 docs"]
  T28 --> T33["T33 npm release"]
  subgraph H["Phase 2: host group"]
    T34["T34 hosts setup route,<br/>join TTL"] --> T36["T36 preflight"]
    T35["T35 clock drift"] --> T38["T38 host status"]
    T34 --> T37["T37 host join"]
    T36 --> T39["T39 setup_host prompt"]
    T37 --> T39
    T38 --> T39
    T39 --> T40["T40 host docs, e2e"]
  end
  T28 --> T34
```

T1, T4, T6, T7, T10, T11 and T12 have no dependencies and can run in parallel.

## Overview

| Task | Area | PR title | Depends on | Waits for |
|---|---|---|---|---|
| T1 | shared | `feat(shared): token scope sets and a minimum scope per route` | — | Q5, Q6 |
| T2 | control | `feat(control): read, run, personas and hosts API tokens` | T1 | Q5, Q6 |
| T3 | control | `feat(control): per-token rate limits` | T2, T4 | Q4 |
| T4 | shared, control | `feat(control): MCP settings with ceilings` | — | Q4 |
| T5 | shared, control | `feat(control): a budget per run` | T2, T4 | Q3 |
| T6 | control | `feat(control): filter findings by run` | — | — |
| T7 | shared, control | `feat(control): re-check a finding after a fix` | — | Q1 |
| T8 | shared, control | `feat(control): plan a run without starting it` | T5 | — |
| T9 | shared, control | `feat(control): record who last edited a persona` | T2 | — |
| T10 | shared, control | `feat(control): jobs keep a copy of their persona` | — | — |
| T11 | shared, control | `feat(control): draft a persona from a description` | — | Q7 |
| T12 | mcp | `build(mcp): new @roverqa/mcp package` | — | Q11 (licence) |
| T13 | mcp | `feat(mcp): typed control client` | T12 | — |
| T14 | mcp | `feat(mcp): small, redacted tool outputs` | T13 | — |
| T15 | mcp | `feat(mcp): tool error model` | T13 | — |
| T16 | mcp | `feat(mcp): tool registry with actions, scopes and toolsets` | T14, T15 | Q17 |
| T17 | mcp | `feat(mcp): whoami and projects tools` | T16 | — |
| T18 | mcp | `feat(mcp): start runs with run lines and a budget` | T17, T8 | Q2, Q8 |
| T19 | mcp | `feat(mcp): ask the user when choices are missing` | T18 | Q9 |
| T20 | mcp | `feat(mcp): elicitation form for run choices` | T19 | — |
| T21 | mcp | `feat(mcp): read, wait for and stop runs` | T17 | Q13 |
| T22 | mcp | `feat(mcp): read findings` | T17, T6 | Q10 |
| T23 | mcp | `feat(mcp): verify a fix` | T22, T7 | Q1 |
| T24 | mcp | `feat(mcp): screens and flows from the map` | T17 | — |
| T25 | mcp | `feat(mcp): read and suggest personas` | T17, T11 | Q7 |
| T26 | mcp | `feat(mcp): save and delete personas` | T25, T9, T10 | Q6 |
| T27 | mcp | `feat(mcp): write a persona prompt` | T26 | — |
| T28 | mcp | `feat(mcp): stdio server for MCP clients` | T20, T21, T23, T24, T27 | — |
| T29 | control | `feat(control): MCP over streamable HTTP` | T28 | Q12 |
| T30 | deploy | `build(deploy): control image ships the MCP server` | T28 | — |
| T31 | e2e | `test(e2e): MCP session against the e2e stack` | T29 | — |
| T32 | docs | `docs(docs): connect a coding agent to Rover` | T28, T29 | — |
| T33 | ci | `ci: publish @roverqa/mcp to npm` | T28 | Q11 |
| T34 | shared, control | `feat(control): host setup info and short join tokens` | T28 | Q15 |
| T35 | host, control | `feat(host): report clock drift` | — | — |
| T36 | mcp | `feat(mcp): host preflight checks` | T34 | Q16 |
| T37 | mcp | `feat(mcp): create a host and return its join command` | T34 | Q15 |
| T38 | mcp | `feat(mcp): wait for a host to come online` | T35, T28 | — |
| T39 | mcp | `feat(mcp): set up a host prompt` | T36, T37, T38 | — |
| T40 | docs, e2e | `docs(docs): set up a host from a coding agent` | T39 | — |

## Phase 1: control and shared

### T1: token scope sets in shared

Tokens hold a set of scopes; every route gets a minimum scope.

| Files | Change |
|---|---|
| `packages/shared/src/api.ts` | `Scope = z.enum(['api', 'agent', 'read', 'run', 'personas', 'hosts'])`. `ApiToken.scopes: Scope[]` (keep `scope` as the first entry for older dashboards). `CreateTokenRequest.scopes`. `ApiRoute` gets `scope?: 'read' \| 'run' \| 'personas' \| 'hosts' \| 'api'` (missing = `api`). Set `read` on the GET routes the tools use (including `getHost`, `listPersonaStats`), `run` on `startRun`, `stopRun`, `findingAction`; `personas` on `putPersona`, `deletePersona`; `hosts` on `createHost`. Export `scopeAllows(held: Scope[], needed)`. |
| `packages/shared/openapi.json` | Regenerated (`packages/shared/scripts/gen-openapi.ts`). |
| `packages/shared/test/api-scopes.test.ts` | New. |

Test first:

- Every route the spec's tool table names has the scope the spec gives it.
- Every route without `scope` is `api`.
- No `agent-transport` route has a new scope.
- `scopeAllows(['run'], 'read')` is true; `scopeAllows(['run'], 'personas')` is false; `scopeAllows(['run', 'personas'], 'personas')` is true.
- `agent` mixed with any other scope fails the schema.

Reuses: `API_ROUTES`, `named()`, the openapi generator.

### T2: scope sets in control

| Files | Change |
|---|---|
| `packages/control/migrations/0033_token_scopes.sql` | New. Rebuild `api_tokens` with a `scopes_json` column and a CHECK that `agent` stands alone (SQLite can't alter a CHECK). Copy `scope` into `scopes_json`. |
| `packages/control/src/auth.ts` | `createToken` takes `scopes[]`; secret prefixes per lowest scope (`rqr_`, `rqx_`, …). `verifyToken(secret, needed)` uses `scopeAllows`. |
| `packages/control/src/http/app.ts` | `checkCaller` uses the route's `scope`. A known token with too small a scope answers `403 forbidden`, `details.needs`. |
| `packages/control/test/token-scopes.test.ts` | New. |

Test first:

- A `read` token gets `200` on `listFindings` and `listPersonaStats`, `403` on `startRun`, `putPersona`, `createHost`, `putSecret`, `createToken`.
- A `run` token gets `201` on `startRun` and `403` on `putPersona`.
- A `run` + `personas` token gets both.
- An `api` token still works everywhere it did; an `agent` token is still refused outside the agent transport.
- Migration: existing `api` and `agent` rows survive with `scopes: [<old scope>]`.

Reuses: `AuthService`, `ControlError('forbidden')`, `packages/control/test/agent-scope.test.ts` as the model, `testControl()` from `test/helpers/control.ts`.

### T3: per-token rate limits

| Files | Change |
|---|---|
| `packages/shared/src/api.ts` | `ApiError.code` gains `rate_limited`. |
| `packages/control/src/util/errors.ts` | `rate_limited` → `429`, `retry_after_s` in `details`, `retry-after` header. |
| `packages/control/src/http/rate-limit.ts` | New. Buckets per token id: reads per minute; starts per hour (`startRun` without `dry_run`, `findingAction` with `verify_fix`); persona writes per hour; hosts per hour. Session callers and `api` tokens are not limited. |
| `packages/control/src/http/app.ts` | Mount after auth. |
| `packages/control/test/rate-limit.test.ts` | New. |

Test first:

- With a fake clock, the 7th start in an hour from one `run` token answers `429` with `retry_after_s`.
- A `dry_run` start doesn't count.
- The 31st persona save in an hour answers `429`.
- Another token is not affected; the limit resets after the hour.

Reuses: the injected `now()` clock the services use, `requestLog` caller ids, `mcp` settings from T4.

### T4: `mcp` settings

| Files | Change |
|---|---|
| `packages/shared/src/api.ts` (`Settings`) | `mcp: { enabled: false, toolsets: ['core'], max_agents_per_run: 2, max_timeout_minutes: 60, max_budget: { vision_calls: 1000, agent_minutes: 120 }, starts_per_hour: 6, active_runs_per_token: 1, reads_per_minute: 120, persona_writes_per_hour: 30, hosts_per_hour: 3 }`. `toolsets` refuses `host`. |
| `packages/control/src/settings.ts` | Defaults, partial update. |
| `docs/reference/settings.md` | `pnpm docs:gen` regenerates the settings table. |
| `packages/control/test/settings-mcp.test.ts` | New. |

Test first:

- Defaults as above.
- `PATCH /settings` with `{ "mcp": { "max_agents_per_run": 4 } }` keeps the other fields.
- `toolsets: ["core", "host"]` answers `400`.

Reuses: the settings deep-merge in `PATCH /settings`.

### T5: a budget per run

| Files | Change |
|---|---|
| `packages/shared/src/api.ts` | `StartRunRequest.limits: { max_vision_calls, max_agent_minutes, max_claude_pct? } \| null` (default null). `Run.limits`, `Run.started_by_token`. |
| `packages/control/migrations/0034_run_limits.sql` | New: `runs.limits_json`, `runs.started_by_token`. |
| `packages/control/src/runs/runs.ts` | `startRun`: a `run`-scope caller must send `limits` (`budget_required`). Refuse with `bad_request` or `budget_too_high`: limits above `mcp.max_budget`, the sum of `count` over fleet lines above `max_agents_per_run`, mission timeouts above `max_timeout_minutes` or null, discovery ends other than `duration`. One active run per token → `conflict`. `stopRun`: a `run`-scope caller stops only its own runs. |
| `packages/control/src/usage/caps.ts` | Per run, the limit is the lower of the global `run_max_*` cap and the run's `limits`. |
| `packages/control/test/run-limits.test.ts` | New. |

Test first:

- A run with `limits.max_vision_calls: 10` stops with `end_reason: usage_cap` after its usage records reach 10, and its findings' verification jobs count.
- Two lines of 2 agents with `max_agents_per_run: 3` answers `bad_request` naming 4 and 3.
- A run without limits behaves as today; each refusal above answers its code.

Reuses: `UsageCaps` evaluation loop (`add('run_max_vision_calls', …)`), `Runs.stopRunForCap`, the usage records of verification jobs that run metrics already sum.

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
| `packages/shared/src/api.ts` | `FindingActionRequest`: `build_id`, `attempts`, `limits` (same object as T5) for `verify_fix`. |
| `packages/control/migrations/0035_fix_check.sql` | New: `findings.fix_check_json`. |
| `packages/control/src/findings/findings.ts` | `action('verify_fix')`: sets `fix_check.state = 'queued'`, keeps the status, adds a history event. |
| `packages/control/src/findings/flow.ts` | Queue repro jobs on the direct path (`purpose: 'confirm'` on the wire, so older agents accept it). On the verdict, set `fixed` (no attempt reproduced, at least `repro_confirm_min` reached the trigger), `still_broken` (`repro_confirm_min` reproduced) or `inconclusive`. |
| `packages/control/test/verify-fix.test.ts` | New. |

Test first:

- With the fake agent, a filed finding whose replays all answer `not_reproduced` ends `fix_check.state: fixed` and stays `filed`.
- Two `reproduced` → `still_broken`.
- Replays that never reach the trigger → `inconclusive`.
- `verify_fix` on a `suspect` answers `409` naming `confirmed, filed`.

Reuses: `FINDING_USER_ACTION_FROM`, `FindingsService.action`, `flow.onReproRequested`, `repro-plan.ts` (direct path), `replay-verdict.ts`, `test/fake-agent.ts`, `test/findings-flow.test.ts` as the model.

### T8: plan a run without starting it

| Files | Change |
|---|---|
| `packages/shared/src/api.ts` | `StartRunRequest.dry_run: boolean` (default false). New response branch `RunPlan: { lines[]: { persona_id, count, start_now, wait, wait_reason: 'no_free_slot' \| 'no_free_app_instance' \| null }, limits, checks_passed: true }`. |
| `packages/control/src/runs/runs.ts` | With `dry_run`, run every check T5 adds, build the plan with `planLaunch` over the online hosts, free app instances and `reserve_verification_slots`, and write nothing. |
| `packages/control/test/run-dry-run.test.ts` | New. |

Test first:

- One host with 1 free slot, a line of 3 agents: `start_now: 1`, `wait: 2`, `wait_reason: no_free_slot`.
- One app instance: the second line's agents wait with `no_free_app_instance`.
- No run, job or rate-limit count is written.
- A refused `limits` answers the same code as a real start.

Reuses: `planLaunch`, `hostCapacity`, `LaunchPlan` in `packages/shared/src/capacity.ts`; the app instance pool in control; `test/helpers/control.ts`.

### T9: persona last editor

| Files | Change |
|---|---|
| `packages/shared/src/config.ts` | `Persona.updated_at: Timestamp \| null`, `Persona.updated_by: { kind: 'token' \| 'session', token_id?, name } \| null`, both optional and ignored on input. |
| `packages/control/src/http/handlers.ts` | `putPersona` sets both from the caller: the token's name, or `dashboard` for a session. |
| `packages/dashboard/src/pages/Personas.tsx` | Show "Edited by `<name>`, `<when>`". |
| `packages/control/test/persona-editor.test.ts` | New. |

Test first:

- A save with a `personas` token named "ci-bot" stores `updated_by.name: "ci-bot"`.
- A save from a session stores `dashboard`.
- A body that sends `updated_by` has it replaced.

Reuses: the caller info `checkCaller` already puts on the context; the existing `putPersona` handler.

### T10: jobs keep a copy of their persona

Today a job stores only `persona_id` and reads the current persona when it is assigned (`runs.ts`). An edit changes queued jobs, and a deleted persona makes them fail.

| Files | Change |
|---|---|
| `packages/control/migrations/0036_job_persona.sql` | New: `jobs.persona_json` (nullable for old rows). |
| `packages/control/src/runs/runs.ts` | Store the persona on every new job (runs and verification jobs). Assignment reads `persona_json`, and falls back to the project's persona for old rows. |
| `packages/control/src/http/handlers.ts` | `deletePersona`: refuse the last persona (`409`); return how many queued or running jobs keep a copy. |
| `packages/control/src/findings/findings.ts` | A finding's persona comes from its job's copy. |
| `packages/control/test/job-persona-copy.test.ts` | New. |

Test first:

- Queue a job, edit the persona's prompt, assign the job: it gets the old prompt.
- Delete the persona with a job queued: the job still runs.
- A finding from before the edit still shows the old name.
- Deleting the last persona answers `409`.

Reuses: the job creation path in `Runs.startRun` and the findings flow; `testControl()`, `fake-agent.ts`.

### T11: suggest route

**Waits for Q7.**

| Files | Change |
|---|---|
| `packages/shared/src/api.ts` | `POST /projects/{project_id}/personas/suggest` (`suggestPersona`, scope `read`): body `{ description }` (max 1,000), response `{ draft, based_on: { preset_id, name, score }, notes[] }`. |
| `packages/control/src/personas/suggest.ts` | New. Embed the description and each preset's name, tagline and habits with the local embedder; pick the closest; return it as a draft without `id`. Notes name what to check (viewport, locale). |
| `packages/control/test/persona-suggest.test.ts` | New. |

Test first:

- "an elderly user new to phones" ranks the grandparent preset first (with the test embedder).
- Nothing is written to the project.
- An empty description answers `400`.

Reuses: `packages/control/src/embedder/index.ts`, `packages/shared/src/persona-presets.ts`.

## Phase 1: the `@roverqa/mcp` package

### T12: package scaffold

| Files | Change |
|---|---|
| `packages/mcp/package.json` | New. `@roverqa/mcp`, bin `roverqa-mcp`, deps `@roverqa/shared`, `@modelcontextprotocol/sdk` (same range as `packages/agent`), `zod`. |
| `packages/mcp/tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts` | Copied from `packages/host`. |
| `packages/mcp/bin/roverqa-mcp.mjs` | New, as `packages/host/bin/roverqa-host.mjs`. |
| `packages/mcp/src/index.ts` | `createRoverMcpServer({ client, scopes, toolsets })` returns an `McpServer` with no tools yet. |
| `packages/mcp/README.md` | Two lines and a link to the user doc. |
| `knip.jsonc`, `release-please-config.json` | Add the package. |
| `packages/mcp/test/server.test.ts` | New. |

Test first: `createRoverMcpServer` connects to an in-memory client transport and `tools/list` returns `[]`.

Reuses: the host package layout, the SDK's `InMemoryTransport`.

### T13: typed control client

| Files | Change |
|---|---|
| `packages/mcp/src/control-client.ts` | New. `call(operationId, { params, query, body })` built from `API_ROUTES`: path, method, response parsing with the route's zod schema. Token from config, `authorization: Bearer`. Timeouts (10 s), one retry on network errors for GETs only. |
| `packages/mcp/test/control-client.test.ts` | New. |

Test first:

- With a fake `fetch`, `call('getFinding', …)` hits `GET /api/v1/findings/fnd_…`, sends the token, parses the body.
- A `409` body becomes a typed error with `code`, `message`, `request_id`.
- The token never appears in a thrown error's message.

Reuses: `API_ROUTES` and its schemas, the shared fixtures (`packages/shared/fixtures`).

### T14: output shaping

| Files | Change |
|---|---|
| `packages/mcp/src/shape.ts` | New. `trim(text, n)`, `dashboardUrl(kind, id)`, `blobUrl(sha)`, `page(items, cursor)`, `untrusted` and `sensitive` schema markers. |
| `packages/mcp/src/redact.ts` | New. Replaces `rq[akrxj]_…` token shapes and the caller's own token with `[redacted]`, except in fields marked `sensitive`; refuses raw 64-hex hashes outside URLs. |
| `packages/mcp/test/safety.test.ts` | New. |

Test first:

- Every output schema (the test walks the registry) has no field named like `secret`, `value`, `token` except `token.id`/`token.name`.
- A fixture finding with a 40 KB repro path shapes to under 8 KB.
- A token string inside a finding title comes out redacted; an `rqj_…` token survives only in a `sensitive` field.

Reuses: the idea and the regexes of `assertTextOnly` in `packages/agent/src/mcp/server.ts`; `public_url` from `GET /health` or config.

### T15: error model

| Files | Change |
|---|---|
| `packages/mcp/src/errors.ts` | New. Maps control codes and network errors to the spec's tool error codes and hints; `scope_missing` names the scope the action needs. |
| `packages/mcp/test/errors.test.ts` | New. |

Test first: one case per row of the spec's error table, `retry_after_s` carried from a `429`, `request_id` carried into `details`.

### T16: tool registry with actions, scopes and toolsets

**Waits for Q17.**

| Files | Change |
|---|---|
| `packages/mcp/src/tools/registry.ts` | New. `defineTool({ name, toolset, pick: 'action' \| 'mode' \| 'what' \| 'id', branches: [{ value, scope, input, output, example, annotations }], describe, run })`. Builds the input schema as a top-level object with one `oneOf` branch per value, each with `additionalProperties: false`. Leaves out branches the token's scopes don't allow, and tools with no branch left. Picks the tool's annotations from the riskiest branch listed. |
| `packages/mcp/src/toolsets.ts` | New. Parses `--toolsets` / `ROVERQA_MCP_TOOLSETS` (`core`, `host`, `readonly`); refuses `host` on the HTTP transport. |
| `packages/mcp/test/tool-visibility.test.ts` | New. |
| `packages/mcp/test/schema-shape.test.ts` | New. |
| `packages/mcp/test/schema-size.test.ts` | New; grows with each tool task. |

Test first:

- With two dummy tools, a `read` token sees only read branches and the `action` enum shrinks.
- A tool whose branches all need `personas` is not listed for `run`.
- `readonly` hides changing branches even for `api`.
- A field outside its branch is a `bad_request` naming the action.
- The size test fails above the spec's budgets (12 KB core, 16 KB with host).

Reuses: the SDK's `registerTool` with `inputSchema`/`outputSchema`; `scopeAllows` from T1.

### T17: whoami and projects

| Files | Change |
|---|---|
| `packages/mcp/src/tools/account.ts` | `rover_whoami`, `rover_projects` (list, or one when `project_id` is given). |
| `packages/mcp/test/tools-account.test.ts` | New. |

Test first:

- A fake control returns a `read` token and two projects.
- The list returns ids, names, target URLs (from `target.instances[].url` or `target.ready.url`), persona count and the default persona.
- With `project_id`, it adds capacity and limits.
- `rover_whoami` lists scopes and toolsets and warns on an `api` token.

Reuses: `getMe`, `getHealth`, `listProjects`, `getProject`, `listHosts`; `TargetApp` and `DEFAULT_APP_INSTANCE_ID` from `packages/shared/src/config.ts`.

### T18: `rover_start`

**Waits for Q2** (start by URL) **and Q8** (default persona).

| Files | Change |
|---|---|
| `packages/mcp/src/tools/start.ts` | New. `rover_start` with `mode: mission \| discovery`. Turns `runs[]` into fleet lines (`persona_id`, `mode`, `count`); `use_defaults` makes one line, one agent, the default persona; `file_issues: false`; `limits` from `budget`; `dry_run` passes through to control. Maps the plan to `lines[]` with `start_now`, `wait`, `wait_reason`. |
| `packages/mcp/src/estimate.ts` | New. Vision calls per agent-minute from `listRunMetrics` of the project's last 5 runs, else `unknown`. |
| `packages/mcp/test/tools-start.test.ts` | New. |

Test first:

- Two run lines send two fleet entries with the same mode.
- `use_defaults` sends one entry for the first persona, `count: 1`, and still needs `budget`.
- `dry_run` sends `dry_run: true` and returns `status: planned`.
- Waiting agents show in `lines[]` with their reason.
- `discovery` with a cron end fails the schema.

Reuses: `MissionMode`, `DiscoveryMode`, `FleetEntry`, `RunMetrics`; routes `startRun`, `listRunMetrics`; T8's plan.

### T19: `input_required`

**Waits for Q9.**

| Files | Change |
|---|---|
| `packages/mcp/src/ask.ts` | New. `needsInput(args)` lists missing `runs`/`budget`. `inputRequired(project)` builds `missing`, `ask`, `choices.cast` (from `getProject` + `listPersonaStats`), `choices.default` (first persona, 1 agent, suggested budget from the estimate), `choices.limits`, `choices.estimate`. |
| `packages/mcp/src/tools/start.ts` | Return `inputRequired` (`isError: false`) before any `POST`. Tool description gains the "ask the user first" line. |
| `packages/mcp/test/ask.test.ts` | New. |

Test first:

- `goal` only: `status: input_required`, `missing: ["runs", "budget"]`, a cast with taglines and habits, no `POST`.
- `runs` given, no `budget`: `missing: ["budget"]`.
- `ask` is one line under 200 characters.
- `isError` is false.

Reuses: T17's project read, T18's estimate, `PersonaStats`.

### T20: elicitation

| Files | Change |
|---|---|
| `packages/mcp/src/elicit.ts` | New. If the client advertised `elicitation` and the transport is stdio, send `elicitation/create`. The form is flat (personas as a multi-select enum, or one boolean each on older protocol versions; agents per persona; max vision calls; max agent minutes). Accept → `dry_run` with the answers → `status: planned`. Decline or cancel → `status: cancelled`. |
| `packages/mcp/src/tools/start.ts` | Try `elicit` before `inputRequired`. |
| `packages/mcp/test/elicitation.test.ts` | New. |

Test first:

- An SDK client with `capabilities.elicitation` gets the form with the cast and defaults.
- Accepting returns `planned` and makes no start.
- Declining returns `cancelled`.
- A client without the capability gets `input_required`.
- The form asks for nothing named like a secret.

Reuses: the SDK's `server.elicitInput`; T19's choices.

### T21: `rover_run` and `rover_stop`

**Waits for Q13** (progress notifications).

| Files | Change |
|---|---|
| `packages/mcp/src/tools/run.ts` | New. `rover_run` by `run_id` (run, metrics, budget) or by `finding_id` (its `fix_check`). With `wait: true`, opens the project's SSE stream, filters `run.updated`, `job.updated`, `finding.updated`, `usage.cap` for the id, returns on a state change, an end state or `max_wait_seconds`. Polls every 5 s when SSE fails. Sends MCP progress notifications when the client passed a progress token. `rover_stop`. |
| `packages/mcp/src/sse.ts` | New. Small SSE reader over `fetch`. |
| `packages/mcp/test/tools-run.test.ts` | New. |

Test first:

- Without `wait`, `rover_run` merges run, metrics and budget.
- With a fake SSE stream, a `run.updated` to `completed` returns `done: true` before the limit.
- No events returns `changed: false` at the limit; a dropped stream falls back to polling; the call never runs past 50 s.
- `rover_stop` maps control's `403` for another token's run.

Reuses: `LiveEvent` in `packages/shared/src/api.ts`, the `streamEvents` route, `getRun`, `getRunMetrics`, `getFinding`, `stopRun`.

### T22: `rover_findings`

**Waits for Q10.**

| Files | Change |
|---|---|
| `packages/mcp/src/tools/findings.ts` | `rover_findings`: list (no id) or one (`finding_id`). Status line from the pipeline; direct path from `repro_analysis.short_path`, else `repro_path`; evidence as URLs; persona as the job ran with it. |
| `packages/mcp/test/tools-findings.test.ts` | New. |

Test first:

- List defaults to `confirmed` and `filed`; `run_id` passes through.
- A finding with a direct path shows it first.
- `include: ["attempts"]` adds attempts and nothing else.
- A cause-not-found finding says so in plain words.

Reuses: `statusLine` in `packages/shared/src/pipeline.ts`, `evidence-steps.ts`, `getFinding`, `listFindings`, `getPipeline`, `getFindingReproPdf` (URL only).

### T23: `rover_verify_fix`

**Waits for Q1.**

| Files | Change |
|---|---|
| `packages/mcp/src/tools/findings.ts` | `rover_verify_fix`: `findingAction` with `verify_fix`, `build_id`, `attempts`, `limits`. |
| `packages/mcp/test/tools-verify.test.ts` | New. |

Test first:

- A `suspect` answers the `conflict` hint naming `confirmed, filed`.
- A `filed` finding returns `fix_check.state: queued`.
- No `budget` fails the schema.

Reuses: T7's action, T15's mapping.

### T24: `rover_map`

| Files | Change |
|---|---|
| `packages/mcp/src/tools/map.ts` | `rover_map` with `what: screens \| flows \| screen`. Filters and pages the `getMap` response in the MCP server. |
| `packages/mcp/test/tools-map.test.ts` | New. |

Test first:

- A 300-screen fixture map pages 50 at a time with a stable cursor.
- `area` and `query` filter; `screen_id` is refused on `screens`.
- Flows list screen names in order.
- `what: screen` trims the description to 1,500 characters and lists open findings.

Reuses: `getMap`, `getScreen`, `Screen`, `Flow`, `Transition`. If `getMap` is too slow on large maps, a follow-up adds paging to the route; not in this plan.

### T25: `rover_personas`: list, get, suggest

**Waits for Q7.**

| Files | Change |
|---|---|
| `packages/mcp/src/tools/personas.ts` | New. `rover_personas` branches `list` (personas from `getProject` merged with `listPersonaStats`), `get` (full persona with `system_prompt`, stats, `updated_by`), `suggest` (T11's route). |
| `packages/mcp/test/tools-personas.test.ts` | New. |

Test first:

- `list` returns name, tagline, habits, viewport, style, runs and bugs found, and `default_persona_id` (the first).
- `get` returns the prompt and `updated_by`.
- `suggest` makes one `POST` to the suggest route and no `PUT`.
- A `read` token sees only these three actions.

Reuses: `getProject`, `listPersonaStats`, `suggestPersona`; `Persona`, `PersonaStats`.

### T26: `rover_personas`: save, delete

**Waits for Q6.**

| Files | Change |
|---|---|
| `packages/mcp/src/tools/personas.ts` | Branches `save` (`putPersona`) and `delete` (`deletePersona`), scope `personas`. With elicitation on stdio, `save` asks the user to confirm in a form showing the name and the prompt; decline → `cancelled`, nothing saved. |
| `packages/mcp/test/tools-personas-write.test.ts` | New. |

Test first:

- A `run` token doesn't see `save` or `delete`; a call anyway answers `scope_missing` naming `personas`.
- `save` returns `updated_by` from control.
- `delete` returns `jobs_keep_copy`; deleting the last persona maps `409` to `conflict`.
- A declined confirm form saves nothing.

Reuses: `putPersona`, `deletePersona`, T20's elicitation helper, T9 and T10.

### T27: `write_persona` prompt

| Files | Change |
|---|---|
| `packages/mcp/src/prompts/write-persona.ts` | New. MCP prompt `write_persona` with argument `description`; the steps of the spec's [prompts table](../../specs/mcp-server.md#mcp-prompts). Listed for any token; the text says saving needs `personas`. |
| `packages/mcp/test/prompts.test.ts` | New. |

Test first: `prompts/list` shows `write_persona`; `prompts/get` with a description returns messages that name `rover_personas` with `suggest` and `save` and say to show the full persona before saving.

Reuses: the SDK's `registerPrompt`.

### T28: stdio server

| Files | Change |
|---|---|
| `packages/mcp/src/cli.ts` | New. Reads `ROVERQA_URL`, `ROVERQA_API_TOKEN`, `--toolsets`; refuses to start without a token or with an `agent` token (checked with `getMe`, which also gives the scopes); logs to stderr only; `StdioServerTransport`. |
| `packages/mcp/test/protocol.test.ts` | New. |

Test first:

- The SDK's `Client` with `StdioClientTransport` spawns the bin against a control from `serverControl()`.
- With a `run` + `personas` token it lists the 9 core tools with their annotations; with `read` it lists 6.
- `rover_projects` returns the fixture project; nothing is written to stdout outside JSON-RPC.

Reuses: `serverControl()` in `packages/control/test/helpers/control.ts`, `packages/agent/test/mcp.test.ts` as the model.

### T29: `/mcp` in control

**Waits for Q12** (OAuth).

| Files | Change |
|---|---|
| `packages/control/package.json` | Depend on `@roverqa/mcp`. |
| `packages/control/src/http/mcp.ts` | New. `POST /mcp` with the SDK's `StreamableHTTPServerTransport` in stateless mode (`sessionIdGenerator: undefined`, JSON responses). `404` when `mcp.enabled` is false. Bearer only; `Origin` absent or equal to `public_url`. Toolsets from `mcp.toolsets`; no elicitation. The tools call control through a loopback `ControlClient` with the caller's token. |
| `packages/control/src/http/app.ts` | Mount before the SPA fallback; the CSRF guard skips `/mcp` because it takes no cookies. |
| `packages/control/test/mcp-route.test.ts` | New. |

Test first:

- `404` while disabled; `401` without a token; a session cookie alone is `401`; a foreign `Origin` is `403`.
- An SDK client over `StreamableHTTPClientTransport` lists tools by scope and reads a finding.
- `rover_start` without a budget returns `input_required`, even for a client that advertises elicitation.
- The request log shows `token:<id>` and the action.

Reuses: `requestLog`, `BODY_LIMITS`, `csrfGuard`, `checkCaller`.

## Phase 1: image, e2e, docs, release

### T30: control image

| Files | Change |
|---|---|
| `deploy/control.Dockerfile` | Copy the built `packages/mcp` and link `roverqa-mcp` on `PATH`. |
| `e2e/` or CI image test | `docker run --rm <IMAGE> roverqa-mcp --version` prints the version. |

Reuses: the existing multi-stage build.

### T31: e2e

| Files | Change |
|---|---|
| `e2e/tests/mcp.spec.ts` | New. Over streamable HTTP against the e2e stack, with a `run` + `personas` token. `rover_start` without budget (`input_required`), then with two run lines and a small budget, `rover_run` with `wait` to the end, `rover_findings` for the run and for one finding, `rover_verify_fix`, `rover_run` on the finding. Then edit the persona and check the old finding still shows the old one. |
| `e2e/scenario.json` | A scenario whose second replay round does not reproduce (the "fixed" build). |
| `deploy/docker-compose.yml` or `e2e/docker-compose.e2e.yml` | `mcp.enabled: true` for the e2e stack only. |

Test first:

- The spec itself.
- It must fail on `main` with `404` on `/mcp`.

Reuses: `e2e/fake-brain`, `e2e/mock-vision`, `E2E_SLOT` ports.

### T32: docs

| Files | Change |
|---|---|
| `docs/coding-agents.md` | New user doc: pick scopes, create a token, add Rover to Claude Code (stdio), to any client (remote), `--toolsets`, check it works, troubleshooting table. |
| `docs/reference/mcp.md` | New reference: tools, actions, inputs, outputs, errors, limits, prompts (moved from the spec once built). |
| `docs/reference/glossary.md` | **Rover MCP server**, **Brain tools**, **Budget**, **Fix check**, **Run line**, **Toolset**. |
| `docs/settings.md` | Token scopes in "Get an API token". |
| `docs/personas.md` | Who can edit personas, last editor, old findings keep their persona. |
| `docs/index.md`, `docs/reference/api.md`, `docs/reference/commands.md` | Index rows; `pnpm docs:gen` for routes and env vars. |
| `docs/specs/mcp-server.md` | Status line: built, link to the reference. |

Check: `pnpm docs:lint`, `pnpm docs:gen:check`, `pnpm docs:review-dates`.

### T33: npm release

**Waits for Q11.**

| Files | Change |
|---|---|
| `packages/mcp/package.json` | Drop `private`, set `publishConfig.provenance`, `files`, licence per Q11. |
| `.github/workflows/release.yml` | Publish `@roverqa/mcp` on a release-please release, with npm provenance (OIDC). |
| `release-please-config.json` | Package entry. |

Check: `npm pack --dry-run` in `packages/mcp` lists only `dist`, `bin`, `README.md`, `LICENSE`.

## Phase 2: host group

Start after T28. The design rule holds in every task: the MCP server starts no process and writes no file.

### T34: host setup info and short join tokens

**Waits for Q15.**

| Files | Change |
|---|---|
| `packages/shared/src/api.ts` | `GET /hosts/setup` (`getHostSetup`, scope `read`): `{ host_image, registry, agent_image, control_url_for_hosts, min_docker: 24, min_disk_mb: 2048, mem_per_slot_mb, arches[] }`. `CreateHostRequest.join_ttl_minutes` (5 to 60, default 60). |
| `packages/control/src/hosts/hosts.ts` | Use `join_ttl_minutes`; a `hosts`-scope token gets at most 15. |
| `packages/control/src/hosts/handlers.ts` | The setup route, from `ROVERQA_HOST_IMAGE` and settings. |
| `packages/control/test/host-setup.test.ts` | New. |

Test first:

- `getHostSetup` with a `read` token returns the host image and its registry.
- A `hosts` token creating a host with `join_ttl_minutes: 60` gets 15; an `api` token gets 60.
- The secret is never in the request log.

Reuses: `HostEnrollment`, `JOIN_TOKEN_TTL_MS`, `LOW_DISK_MB` from `packages/host/src/doctor.ts`.

### T35: clock drift

| Files | Change |
|---|---|
| `packages/host/src/` (status frame) | Send the supervisor's clock with each status frame. |
| `packages/control/src/hosts/hub.ts` | Compare with control's clock; above 5 s, set `Host.problem` to "clock drift" with the fix. |
| `packages/control/test/host-clock.test.ts` | New. |

Test first: a frame 30 s ahead sets the problem; a frame 1 s ahead clears it.

Reuses: the status frame and `Host.problem` path the dashboard already shows.

### T36: `rover_host_preflight`

**Waits for Q16.**

| Files | Change |
|---|---|
| `packages/mcp/src/host/preflight.ts` | New. The checks of the spec's [preflight table](../../specs/mcp-server.md#preflight-checks), through injected readers: `os`, `statfs`, a Docker socket `GET /version`, listen-and-close on ports, `fetch` for control and the registry, control's `Date` header for the clock. |
| `packages/mcp/src/host/fixes.ts` | New. The fixed table of fix commands and links per OS. No command is built from input text. |
| `packages/mcp/src/tools/host.ts` | New. `rover_host_preflight` in the `host` toolset, stdio only. |
| `packages/mcp/test/host-preflight.test.ts` | New. |

Test first:

- Each check passes and fails with fakes, and each failure carries its fix from the table.
- Spies on `child_process` and `fs` writes see no call during the whole tool.
- Inside a container it says the checks cover the container.

Reuses: T34's setup route; the checks and wording of `packages/host/src/doctor.ts`; the [agent hosts](../../agent-hosts.md#before-you-start) requirements.

### T37: `rover_host_join`

**Waits for Q15.**

| Files | Change |
|---|---|
| `packages/mcp/src/tools/host.ts` | `rover_host_join`, scope `hosts`: `createHost` with `join_ttl_minutes: 15`; returns `host`, `command` (marked `sensitive`), `expires_at`, `next`. |
| `packages/mcp/test/host-join.test.ts` | New. |

Test first:

- The result holds the command from control, unchanged.
- No process is spawned.
- A `read` token doesn't see the tool.
- The `rqj_…` token appears only in `command`.

Reuses: `createHost`, T14's `sensitive` marker.

### T38: `rover_host_status`

| Files | Change |
|---|---|
| `packages/mcp/src/tools/host.ts` | `rover_host_status`: `getHost`; with `wait`, polls every 5 s up to `max_wait_seconds` until `online` with a passing doctor report. Maps the state to the spec's [problems](../../specs/mcp-server.md#host-status-problems). |
| `packages/mcp/test/host-status.test.ts` | New. |

Test first: one case per problem row (Docker unreachable, wrong public URL, clock drift, never connected, no agent image, failing doctor check), and `done: true` on online.

Reuses: `Host`, `HostDocker`, `HostDoctorReport`, T21's wait loop.

### T39: `setup_host` prompt

| Files | Change |
|---|---|
| `packages/mcp/src/prompts/setup-host.ts` | New. MCP prompt `setup_host` (arguments `name`, `max_agents`), listed only with the host group and `hosts`. Steps: preflight, fix step by step with the user's approval, join, run the command, wait, smoke mission with one agent and a 50-call budget. |
| `packages/mcp/test/prompts.test.ts` | Extend. |

Test first: hidden without the host group; with it, the messages name the three host tools and `rover_start`, and say to ask before each command.

Reuses: T27's prompt helper.

### T40: host docs and e2e

| Files | Change |
|---|---|
| `docs/coding-agents.md` | Section "Set up a host from a coding agent". |
| `docs/agent-hosts.md` | One line pointing to it. |
| `e2e/tests/mcp-host.spec.ts` | New. Over stdio against the e2e stack: preflight with fakes, join, run the command in the test (not the MCP server), status until online. |

Check: `pnpm docs:lint`; the e2e spec fails before T39.

## What this plan reuses

| Existing code | Used by |
|---|---|
| `API_ROUTES`, zod schemas, `openapi.json` (`packages/shared/src/api.ts`) | T1, T13, every tool |
| `AuthService`, `checkCaller` (`packages/control/src/auth.ts`, `http/app.ts`) | T2, T9, T29 |
| Usage caps service (`packages/control/src/usage/caps.ts`) | T5 |
| `Runs.startRun`, `stopRun`, `stopRunForCap`, job creation (`packages/control/src/runs/runs.ts`) | T5, T8, T10, T18 |
| `planLaunch`, `hostCapacity` (`packages/shared/src/capacity.ts`) | T8, T18 |
| `Persona`, `PersonaStats`, `putPersona`, `deletePersona`, `listPersonaStats` | T9, T10, T25, T26 |
| `packages/shared/src/persona-presets.ts`, the embedder (`packages/control/src/embedder/index.ts`) | T11 |
| `FindingsService.action`, findings flow, `repro-plan.ts`, `replay-verdict.ts` | T7 |
| `FINDING_USER_ACTION_FROM` (`packages/shared/src/model/findings.ts`) | T7, T23 |
| `statusLine` (`packages/shared/src/pipeline.ts`) | T22 |
| `LiveEvent`, `streamEvents` | T21 |
| `Host`, `HostEnrollment`, `createHost`, host doctor (`packages/shared/src/model/hosts.ts`, `packages/host/src/doctor.ts`) | T34 to T38 |
| `@modelcontextprotocol/sdk`, `assertTextOnly` idea (`packages/agent/src/mcp/server.ts`) | T12, T14, T16, T20, T27, T28, T29 |
| Test helpers: `testControl`, `serverControl`, `fake-agent.ts`, shared fixtures | T2 to T11, T28, T29 |
| e2e stack: fake brain, mock vision, slots | T31, T40 |

## Troubleshooting

| Problem | Fix |
|---|---|
| `Generated docs are out of date` after T1, T4, T5, T8, T11, T34 | `pnpm docs:gen` and commit `docs/reference/*.md`. |
| `openapi.json` drift in CI | Run the shared openapi generator and commit the file. |
| Migration test fails on the token table rebuild | Copy the rows with their `scope` before dropping the old table; keep the foreign key from `agents.token_id`. |
| SDK client hangs in `protocol.test.ts` | Something wrote to stdout. Log to stderr only. |
| `schema-size.test.ts` fails after a new action | Shorten the description or the example first; raise the budget only with the maintainer's OK. |
| A client rejects the input schema | Check `schema-shape.test.ts`: the top level must be `type: "object"`. |
| `knip` reports the new package's exports | Add `packages/mcp` entry points to `knip.jsonc`. |
