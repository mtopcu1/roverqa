# Rover MCP server: implementation plan

Bite-sized tasks to build the [Rover MCP server spec](../../specs/mcp-server.md). For contributors and coding agents. Each task names its files, the test to write first, what it depends on and which existing code it reuses.

> [!NOTE]
> Status: **draft for review**, together with the spec. Tasks marked **Waits for Q1** (or another number) depend on that [open question](../../specs/mcp-server.md#open-questions); the plan builds the proposed default and the task changes only if the answer differs.

## How to work this plan

1. Take the lowest-numbered task whose dependencies are merged.
2. Write the test first and watch it fail for the right reason.
3. Make it pass with the smallest change; run the package's tests and `pnpm typecheck` at the repo root.
4. One task, one PR, titled as the task says (Conventional Commits).
5. Regenerate generated docs when a task changes routes, settings or env vars (`pnpm docs:gen`).

## Order

```mermaid
flowchart TD
  T1["T1 scopes in shared"] --> T2["T2 scopes in control"]
  T2 --> T3["T3 rate limits"]
  T4["T4 mcp settings"] --> T3
  T4 --> T5["T5 run limits"]
  T2 --> T5
  T6["T6 run_id filter"]
  T7["T7 verify_fix action"]
  T8["T8 package scaffold"] --> T9["T9 control client"]
  T9 --> T10["T10 output shaping"]
  T9 --> T11["T11 error mapping"]
  T10 --> T12["T12 read tools"]
  T11 --> T12
  T12 --> T13["T13 run tools"]
  T5 --> T13
  T12 --> T14["T14 wait"]
  T12 --> T15["T15 finding tools"]
  T6 --> T15
  T15 --> T16["T16 verify_fix tool"]
  T7 --> T16
  T12 --> T17["T17 map tools"]
  T13 --> T18["T18 stdio bin"]
  T14 --> T18
  T16 --> T18
  T17 --> T18
  T18 --> T19["T19 /mcp route"]
  T18 --> T20["T20 control image"]
  T19 --> T21["T21 e2e"]
  T18 --> T22["T22 docs"]
  T19 --> T22
  T18 --> T23["T23 npm release"]
```

T1, T4, T6, T7 and T8 have no dependencies and can run in parallel.

## Overview

| Task | Area | PR title | Depends on | Waits for |
|---|---|---|---|---|
| T1 | shared | `feat(shared): read and run token scopes, a minimum scope per route` | — | Q5 |
| T2 | control | `feat(control): read and run API tokens` | T1 | Q5 |
| T3 | control | `feat(control): per-token rate limits` | T2, T4 | Q4 |
| T4 | shared, control | `feat(control): MCP settings with ceilings` | — | Q4 |
| T5 | shared, control | `feat(control): a budget per run` | T2, T4 | Q3 |
| T6 | control | `feat(control): filter findings by run` | — | — |
| T7 | shared, control | `feat(control): re-check a finding after a fix` | — | Q1 |
| T8 | mcp | `build(mcp): new @roverqa/mcp package` | — | Q7 (licence) |
| T9 | mcp | `feat(mcp): typed control client` | T8 | — |
| T10 | mcp | `feat(mcp): small, redacted tool outputs` | T9 | — |
| T11 | mcp | `feat(mcp): tool error model` | T9 | — |
| T12 | mcp | `feat(mcp): whoami and project tools` | T10, T11 | — |
| T13 | mcp | `feat(mcp): start, read and stop runs` | T12, T5 | Q2 |
| T14 | mcp | `feat(mcp): wait for a run or a fix check` | T12 | Q9 |
| T15 | mcp | `feat(mcp): read findings` | T12, T6 | — |
| T16 | mcp | `feat(mcp): verify a fix` | T15, T7 | Q1 |
| T17 | mcp | `feat(mcp): screens and flows from the map` | T12 | — |
| T18 | mcp | `feat(mcp): stdio server for MCP clients` | T13, T14, T16, T17 | — |
| T19 | control | `feat(control): MCP over streamable HTTP` | T18 | Q8 |
| T20 | deploy | `build(deploy): control image ships the MCP server` | T18 | — |
| T21 | e2e | `test(e2e): MCP session against the e2e stack` | T19 | — |
| T22 | docs | `docs(docs): connect a coding agent to Rover` | T18, T19 | — |
| T23 | ci | `ci: publish @roverqa/mcp to npm` | T18 | Q7 |

## Control and shared

### T1: token scopes in shared

Add `read` and `run` to the token scopes and give every route a minimum scope.

| Files | Change |
|---|---|
| `packages/shared/src/api.ts` | `ApiToken.scope` and `CreateTokenRequest.scope`: `z.enum(['api', 'agent', 'read', 'run'])`. `ApiRoute` gets `scope?: 'read' \| 'run' \| 'api'` (missing = `api`). Set `read` on the GET routes the MCP tools use, `run` on `startRun`, `stopRun`, `findingAction`. |
| `packages/shared/openapi.json` | Regenerated (`packages/shared/scripts/gen-openapi.ts`). |
| `packages/shared/test/api-scopes.test.ts` | New. |

Test first:

- Every route the spec's tool table names has the scope the spec gives it.
- Every route without `scope` is `api`.
- No `agent-transport` route has a `read`/`run` scope.

Reuses: `API_ROUTES`, `named()`, the openapi generator.

### T2: scopes in control

| Files | Change |
|---|---|
| `packages/control/migrations/0033_token_scopes.sql` | New. Rebuild `api_tokens` with `CHECK (scope IN ('api', 'agent', 'read', 'run'))` (SQLite can't alter a CHECK). |
| `packages/control/src/auth.ts` | `createToken` takes the new scopes, secret prefix `rqr_` / `rqx_`. `verifyToken(secret, allowed: Scope[])`. |
| `packages/control/src/http/app.ts` | `checkCaller` uses the route's `scope`: `api` accepts `api`; `run` accepts `api`, `run`; `read` accepts `api`, `run`, `read`. A known token with too small a scope answers `403 forbidden`, `details.needs`. |
| `packages/control/test/token-scopes.test.ts` | New. |

Test first:

- A `read` token gets `200` on `listFindings` and `403` on `startRun`, `putSecret`, `createToken`.
- A `run` token gets `201` on `startRun`.
- An `api` token still works everywhere it did.
- An `agent` token is still refused outside the agent transport.
- Migration: existing `api` and `agent` rows survive.

Reuses: `AuthService`, `ControlError('forbidden')`, `packages/control/test/agent-scope.test.ts` as the model, `testControl()` from `test/helpers/control.ts`.

### T3: per-token rate limits

| Files | Change |
|---|---|
| `packages/shared/src/api.ts` | `ApiError.code` gains `rate_limited`. |
| `packages/control/src/util/errors.ts` | `rate_limited` → `429`, `retry_after_s` in `details`, `retry-after` header. |
| `packages/control/src/http/rate-limit.ts` | New. Token bucket per token id: reads per minute, starts per hour (routes `startRun` and `findingAction` with `verify_fix`). Session callers and `api` tokens are not limited. |
| `packages/control/src/http/app.ts` | Mount after auth. |
| `packages/control/test/rate-limit.test.ts` | New. |

Test first:

- With a fake clock, the 7th start in an hour from one `run` token answers `429` with `retry_after_s`.
- Another token is not affected.
- The limit resets after the hour.

Reuses: the injected `now()` clock the services use, `requestLog` caller ids, `mcp` settings from T4.

### T4: `mcp` settings

| Files | Change |
|---|---|
| `packages/shared/src/api.ts` (`Settings`) | `mcp: { enabled: false, max_agents_per_run: 2, max_timeout_minutes: 60, max_budget: { vision_calls: 1000, agent_minutes: 120 }, starts_per_hour: 6, active_runs_per_token: 1, reads_per_minute: 120 }` |
| `packages/control/src/settings.ts` | Defaults, partial update. |
| `docs/reference/settings.md` | `pnpm docs:gen` regenerates the settings table. |
| `packages/control/test/settings-mcp.test.ts` | New. |

Test first:

- Defaults as above.
- `PATCH /settings` with `{ "mcp": { "max_agents_per_run": 4 } }` keeps the other fields.

Reuses: the settings deep-merge in `PATCH /settings`.

### T5: a budget per run

| Files | Change |
|---|---|
| `packages/shared/src/api.ts` | `StartRunRequest.limits: { max_vision_calls, max_agent_minutes, max_claude_pct? } \| null` (default null). `Run.limits`, `Run.started_by_token`. |
| `packages/control/migrations/0034_run_limits.sql` | New: `runs.limits_json`, `runs.started_by_token`. |
| `packages/control/src/runs/runs.ts` | `startRun`: a `run`-scope caller must send `limits` (`budget_required`); limits above `mcp.max_budget`, agents above `max_agents_per_run`, mission timeouts above `max_timeout_minutes` or null, discovery ends other than `duration` → `bad_request` / `budget_too_high`; one active run per token → `conflict`. `stopRun`: a `run`-scope caller stops only its own runs. |
| `packages/control/src/usage/caps.ts` | Per run, the limit is the lower of the global `run_max_*` cap and the run's `limits`. |
| `packages/control/test/run-limits.test.ts` | New. |

Test first:

- A run with `limits.max_vision_calls: 10` stops with `end_reason: usage_cap` after its usage records reach 10, and its findings' verification jobs count.
- A run without limits behaves as today.
- Each refusal above answers its code.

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
| `packages/control/src/findings/flow.ts` | Queue repro jobs on the direct path (`purpose: 'confirm'` on the wire, so older agents accept it); on the verdict, set `fixed` (no attempt reproduced, at least `repro_confirm_min` reached the trigger), `still_broken` (`repro_confirm_min` reproduced) or `inconclusive`. |
| `packages/control/test/verify-fix.test.ts` | New. |

Test first:

- With the fake agent, a filed finding whose replays all answer `not_reproduced` ends `fix_check.state: fixed` and stays `filed`.
- Two `reproduced` → `still_broken`.
- Replays that never reach the trigger → `inconclusive`.
- `verify_fix` on a `suspect` answers `409` naming `confirmed, filed`.

Reuses: `FINDING_USER_ACTION_FROM`, `FindingsService.action`, `flow.onReproRequested`, `repro-plan.ts` (direct path), `replay-verdict.ts`, `test/fake-agent.ts`, `test/findings-flow.test.ts` as the model.

## The `@roverqa/mcp` package

### T8: package scaffold

| Files | Change |
|---|---|
| `packages/mcp/package.json` | New. `@roverqa/mcp`, bin `roverqa-mcp`, deps `@roverqa/shared`, `@modelcontextprotocol/sdk` (same range as `packages/agent`), `zod`. |
| `packages/mcp/tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts` | Copied from `packages/host`. |
| `packages/mcp/bin/roverqa-mcp.mjs` | New, as `packages/host/bin/roverqa-host.mjs`. |
| `packages/mcp/src/index.ts` | `createRoverMcpServer(client)` returns an `McpServer` with no tools yet. |
| `packages/mcp/README.md` | Two lines and a link to the user doc. |
| `knip.jsonc`, `release-please-config.json` | Add the package. |
| `packages/mcp/test/server.test.ts` | New. |

Test first: `createRoverMcpServer` connects to an in-memory client transport and `tools/list` returns `[]`.

Reuses: the host package layout, the SDK's `InMemoryTransport`.

### T9: typed control client

| Files | Change |
|---|---|
| `packages/mcp/src/control-client.ts` | New. `call(operationId, { params, query, body })` built from `API_ROUTES`: path, method, response parsing with the route's zod schema. Token from config, `authorization: Bearer`. Timeouts (10 s), one retry on network errors for GETs only. |
| `packages/mcp/test/control-client.test.ts` | New. |

Test first:

- With a fake `fetch`, `call('getFinding', …)` hits `GET /api/v1/findings/fnd_…`, sends the token, parses the body.
- A `409` body becomes a typed error with `code`, `message`, `request_id`.
- The token never appears in a thrown error's message.

Reuses: `API_ROUTES` and its schemas, the shared fixtures (`packages/shared/fixtures`).

### T10: output shaping

| Files | Change |
|---|---|
| `packages/mcp/src/shape.ts` | New. `trim(text, n)`, `dashboardUrl(kind, id)`, `blobUrl(sha)`, `page(items, cursor)`, `untrusted` schema marker. |
| `packages/mcp/src/redact.ts` | New. Replaces `rq[akrx]_…` token shapes and the caller's own token with `[redacted]`; refuses raw 64-hex hashes outside URLs. |
| `packages/mcp/test/safety.test.ts` | New. |

Test first:

- Every tool output schema (once tools exist, the test walks the registry) has no field named like `secret`, `value`, `token` except `token.id`/`token.name`.
- A fixture finding with a 40 KB repro path shapes to under 8 KB.
- A token string inside a finding title comes out redacted.

Reuses: the idea and the regexes of `assertTextOnly` in `packages/agent/src/mcp/server.ts`; `public_url` from `GET /health` or config.

### T11: error model

| Files | Change |
|---|---|
| `packages/mcp/src/errors.ts` | New. Maps control codes and network errors to the spec's tool error codes and hints. |
| `packages/mcp/test/errors.test.ts` | New. |

Test first: one case per row of the spec's error table, `retry_after_s` carried from a `429`, `request_id` carried into `details`.

### T12: whoami and projects

| Files | Change |
|---|---|
| `packages/mcp/src/tools/registry.ts` | New. `defineTool({ name, description, input, output, scope, annotations, run })`; registers with `structuredContent` + a text summary. |
| `packages/mcp/src/tools/account.ts` | `rover_whoami`, `rover_list_projects`. |
| `packages/mcp/test/tools-account.test.ts` | New. |

Test first:

- A fake control returns a `read` token and two projects.
- `rover_list_projects` returns ids, names, target URLs (from `target.instances[].url` or `target.ready.url`) and personas.
- `rover_whoami` warns on an `api` token.

Reuses: `getMe`, `getHealth`, `listProjects`; `TargetApp` and `DEFAULT_APP_INSTANCE_ID` from `packages/shared/src/config.ts`.

### T13: run tools

**Waits for Q2** (start by URL).

| Files | Change |
|---|---|
| `packages/mcp/src/tools/runs.ts` | `rover_start_mission`, `rover_start_discovery`, `rover_get_run`, `rover_stop_run`. Builds one `FleetEntry`; `file_issues: false`; `limits` from `budget`; `dry_run` runs the checks and the estimate only. |
| `packages/mcp/src/estimate.ts` | New. Vision calls per agent-minute from `listRunMetrics` of the project's last 5 runs, else `unknown`. |
| `packages/mcp/test/tools-runs.test.ts` | New. |

Test first:

- A call without `budget` fails the input schema.
- `dry_run` makes no `POST`.
- A start sends exactly one fleet entry with the mission goal and the timeout.
- `rover_get_run` merges run, metrics and budget.
- `rover_stop_run` maps control's `403` for another token's run.

Reuses: `MissionMode`, `DiscoveryMode`, `FleetEntry`, `RunMetrics`; routes `startRun`, `getRun`, `getRunMetrics`, `listRunMetrics`, `stopRun`.

### T14: `rover_wait`

**Waits for Q9** (progress notifications).

| Files | Change |
|---|---|
| `packages/mcp/src/tools/wait.ts` | New. Opens the project's SSE stream, filters `run.updated`, `job.updated`, `finding.updated`, `usage.cap` for the id, returns on a state change, an end state or `max_wait_seconds`. Falls back to polling `getRun`/`getFinding` every 5 s when SSE fails. Sends MCP progress notifications when the client passed a progress token. |
| `packages/mcp/src/sse.ts` | New. Small SSE reader over `fetch`. |
| `packages/mcp/test/tools-wait.test.ts` | New. |

Test first:

- With a fake SSE stream, a `run.updated` to `completed` returns `done: true` before the limit.
- No events returns `changed: false` at the limit.
- A dropped stream falls back to polling.
- The call never runs past 50 s.

Reuses: `LiveEvent` in `packages/shared/src/api.ts`, the `streamEvents` route.

### T15: finding tools

| Files | Change |
|---|---|
| `packages/mcp/src/tools/findings.ts` | `rover_list_findings`, `rover_get_finding`. Status line from the pipeline; direct path from `repro_analysis.short_path`, else `repro_path`; evidence as URLs. |
| `packages/mcp/test/tools-findings.test.ts` | New. |

Test first:

- List defaults to `confirmed` and `filed`.
- `run_id` passes through.
- A finding with a direct path shows it first.
- `include: ["attempts"]` adds attempts and nothing else.
- A cause-not-found finding says so in plain words.

Reuses: `statusLine` in `packages/shared/src/pipeline.ts`, `evidence-steps.ts`, `getFinding`, `listFindings`, `getPipeline`, `getFindingReproPdf` (URL only).

### T16: `rover_verify_fix`

**Waits for Q1.**

| Files | Change |
|---|---|
| `packages/mcp/src/tools/findings.ts` | `rover_verify_fix`: `findingAction` with `verify_fix`, `build_id`, `attempts`, `limits`. `rover_wait` learns `finding_id` (the `fix_check` state). |
| `packages/mcp/test/tools-verify.test.ts` | New. |

Test first:

- A `suspect` answers the `conflict` hint naming `confirmed, filed`.
- A `filed` finding returns `fix_check.state: queued`.
- Budget rules as in T13.

Reuses: T7's action, T11's mapping.

### T17: map tools

| Files | Change |
|---|---|
| `packages/mcp/src/tools/map.ts` | `rover_list_screens`, `rover_list_flows`, `rover_get_screen`. Filters and pages the `getMap` response in the MCP server. |
| `packages/mcp/test/tools-map.test.ts` | New. |

Test first:

- A 300-screen fixture map pages 50 at a time with a stable cursor.
- `area` and `query` filter.
- Flows list screen names in order.
- `rover_get_screen` trims the description to 1,500 characters and lists open findings.

Reuses: `getMap`, `getScreen`, `Screen`, `Flow`, `Transition`. If `getMap` is too slow on large maps, a follow-up adds paging to the route; not in this plan.

### T18: stdio server

| Files | Change |
|---|---|
| `packages/mcp/src/cli.ts` | New. Reads `ROVERQA_URL`, `ROVERQA_API_TOKEN`; refuses to start without a token or with an `agent` token (checked with `getMe`); logs to stderr only; `StdioServerTransport`. |
| `packages/mcp/test/protocol.test.ts` | New. |

Test first:

- The SDK's `Client` with `StdioClientTransport` spawns the bin against a control from `serverControl()` and lists the 13 tools with their annotations.
- `rover_list_projects` returns the fixture project.
- Nothing is written to stdout outside JSON-RPC.

Reuses: `serverControl()` in `packages/control/test/helpers/control.ts`, `packages/agent/test/mcp.test.ts` as the model.

## Remote, e2e, docs, release

### T19: `/mcp` in control

**Waits for Q8** (OAuth).

| Files | Change |
|---|---|
| `packages/control/package.json` | Depend on `@roverqa/mcp`. |
| `packages/control/src/http/mcp.ts` | New. `POST /mcp` with the SDK's `StreamableHTTPServerTransport` in stateless mode (`sessionIdGenerator: undefined`, JSON responses). `404` when `mcp.enabled` is false. Bearer only; `Origin` absent or equal to `public_url`. The tools call control through a loopback `ControlClient` with the caller's token. |
| `packages/control/src/http/app.ts` | Mount before the SPA fallback; the CSRF guard skips `/mcp` because it takes no cookies. |
| `packages/control/test/mcp-route.test.ts` | New. |

Test first:

- `404` while disabled.
- `401` without a token.
- A session cookie alone is `401`.
- A foreign `Origin` is `403`.
- An SDK client over `StreamableHTTPClientTransport` lists tools and reads a finding.
- The request log shows `token:<id>`.

Reuses: `requestLog`, `BODY_LIMITS`, `csrfGuard`, `checkCaller`.

### T20: control image

| Files | Change |
|---|---|
| `deploy/control.Dockerfile` | Copy the built `packages/mcp` and link `roverqa-mcp` on `PATH`. |
| `e2e/` or CI image test | `docker run --rm <IMAGE> roverqa-mcp --version` prints the version. |

Reuses: the existing multi-stage build.

### T21: e2e

| Files | Change |
|---|---|
| `e2e/tests/mcp.spec.ts` | New. Over streamable HTTP against the e2e stack: create a `run` token, `rover_start_mission` with a small budget, `rover_wait` to the end, `rover_list_findings` for the run, `rover_get_finding`, `rover_verify_fix`, `rover_wait` on the finding. |
| `e2e/scenario.json` | A scenario whose second replay round does not reproduce (the "fixed" build). |
| `deploy/docker-compose.yml` or `e2e/docker-compose.e2e.yml` | `mcp.enabled: true` for the e2e stack only. |

Test first:

- The spec itself.
- It must fail on `main` with `404` on `/mcp`.

Reuses: `e2e/fake-brain`, `e2e/mock-vision`, `E2E_SLOT` ports.

### T22: docs

| Files | Change |
|---|---|
| `docs/coding-agents.md` | New user doc: create a `read`/`run` token, add Rover to Claude Code (stdio), to any client (remote), check it works, troubleshooting table. |
| `docs/reference/mcp.md` | New reference: tools, inputs, outputs, errors, limits (moved from the spec once built). |
| `docs/reference/glossary.md` | **Rover MCP server**, **Brain tools**, **Budget**, **Fix check**. |
| `docs/settings.md` | Token scopes in "Get an API token". |
| `docs/index.md`, `docs/reference/api.md`, `docs/reference/commands.md` | Index rows; `pnpm docs:gen` for routes and env vars. |
| `docs/specs/mcp-server.md` | Status line: built, link to the reference. |

Check: `pnpm docs:lint`, `pnpm docs:gen:check`, `pnpm docs:review-dates`.

### T23: npm release

**Waits for Q7.**

| Files | Change |
|---|---|
| `packages/mcp/package.json` | Drop `private`, set `publishConfig.provenance`, `files`, licence per Q7. |
| `.github/workflows/release.yml` | Publish `@roverqa/mcp` on a release-please release, with npm provenance (OIDC). |
| `release-please-config.json` | Package entry. |

Check: `npm pack --dry-run` in `packages/mcp` lists only `dist`, `bin`, `README.md`, `LICENSE`.

## What this plan reuses

| Existing code | Used by |
|---|---|
| `API_ROUTES`, zod schemas, `openapi.json` (`packages/shared/src/api.ts`) | T1, T9, every tool |
| `AuthService`, `checkCaller` (`packages/control/src/auth.ts`, `http/app.ts`) | T2, T19 |
| Usage caps service (`packages/control/src/usage/caps.ts`) | T5 |
| `Runs.startRun`, `stopRun`, `stopRunForCap` (`packages/control/src/runs/runs.ts`) | T5, T13 |
| `FindingsService.action`, findings flow, `repro-plan.ts`, `replay-verdict.ts` | T7 |
| `FINDING_USER_ACTION_FROM` (`packages/shared/src/model/findings.ts`) | T7, T16 |
| `statusLine` (`packages/shared/src/pipeline.ts`) | T15 |
| `LiveEvent`, `streamEvents` | T14 |
| `@modelcontextprotocol/sdk`, `assertTextOnly` idea (`packages/agent/src/mcp/server.ts`) | T8, T10, T18, T19 |
| Test helpers: `testControl`, `serverControl`, `fake-agent.ts`, shared fixtures | T2 to T7, T18, T19 |
| e2e stack: fake brain, mock vision, slots | T21 |

## Troubleshooting

| Problem | Fix |
|---|---|
| `Generated docs are out of date` after T1, T4, T5 | `pnpm docs:gen` and commit `docs/reference/*.md`. |
| `openapi.json` drift in CI | Run the shared openapi generator and commit the file. |
| Migration test fails on the token table rebuild | Copy the rows with their `scope` before dropping the old table; keep the foreign key from `agents.token_id`. |
| SDK client hangs in `protocol.test.ts` | Something wrote to stdout. Log to stderr only. |
| `knip` reports the new package's exports | Add `packages/mcp` entry points to `knip.jsonc`. |
