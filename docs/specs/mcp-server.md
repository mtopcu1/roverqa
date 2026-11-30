# Rover MCP server: spec

A proposal for M2: an MCP server so coding agents (Claude Code, Cursor and other MCP clients) can use Rover. The agent starts a mission or discovery run, waits for results, reads findings with evidence and repro steps, re-checks a finding after a fix and reads the map. For the maintainer to review; nothing here is built yet. The task list is in [the implementation plan](../superpowers/plans/mcp-server.md).

> [!NOTE]
> Status: **draft for review**. Decisions come after review: this page proposes defaults and lists [open questions](#open-questions) at the end. It adds no decision file.

> [!WARNING]
> Not to be confused with the **brain tools**: the MCP server inside every agent (`roverqa-agent mcp`, [`packages/shared/src/mcp.ts`](../../packages/shared/src/mcp.ts)) that the brain uses to drive one agent. This spec is a second, separate MCP server that talks to **control**, for coding agents outside Rover.

## Goals

| # | Goal |
|---|---|
| G1 | A coding agent can start a **mission** or a **discovery** run on a project, with an explicit budget. |
| G2 | It can wait for a run, or poll it, without holding a long connection open. |
| G3 | It can read findings: summary, expected vs actual, severity, direct repro path, evidence links, issue link. |
| G4 | It can ask Rover to re-check a finding after a fix, and read the verdict. |
| G5 | It can list screens and flows from the map, to know what Rover has seen. |
| G6 | Every tool maps onto an existing control route, or onto a small, named addition to control. |
| G7 | Safe by default: scoped tokens, a budget on every call that spends money, small outputs, no secrets. |

## Non-goals

| Not in scope | Why |
|---|---|
| Admin: settings, secrets, tokens, hosts, credentials, personas, vision endpoints | The dashboard and the HTTP API cover it. An agent that can change caps can remove its own guard rails. |
| Map corrections (merge, split, rename), review queue answers | Judgment calls for a person in the dashboard. |
| Filing GitHub issues from the MCP server | Filing stays a human or project-policy step. Runs started over MCP default to `file_issues: false`. |
| Live feed streaming, screenshots inline by default | Too large for an agent's context. Evidence goes by URL ([small results](#how-results-stay-small)). |
| Replacing the brain tools | Different user, different server. Nothing in the agent changes. |
| Logging in with the admin password | Tokens only ([auth](#auth)). |
| The big M2 features led by the maintainer | Out of scope for this page. |

## Users

| User | Where the coding agent runs | Transport |
|---|---|---|
| A developer on their laptop | Claude Code, Cursor or another MCP client, next to their code | stdio (`npx`) |
| A CI job | Headless Claude Code (or another agent) in a pipeline | stdio in the job, or remote HTTP |
| A team with a shared control | Any MCP client that supports remote servers | Streamable HTTP on control |

## Example sessions

### Check a change before pushing

1. The developer asks: "Have Rover try to break task filtering on the staging build."
2. The agent calls `rover_list_projects`, picks the project whose target URL is staging.
3. It calls `rover_start_mission` with the goal, `agents: 1`, `timeout_minutes: 20` and a budget of 400 vision calls.
4. It calls `rover_wait` on the run, again and again, each call up to 50 seconds, until the run ends.
5. It calls `rover_list_findings` for that run, then `rover_get_finding` on the confirmed one.
6. It reads the direct repro path and the expected vs actual text, opens the code, fixes the bug.

### Re-check a finding after a fix

1. The developer deploys the fix to the same target and asks: "Is `fnd_…` fixed?"
2. The agent calls `rover_verify_fix` with the finding id, the new `build_id` and a budget.
3. It calls `rover_wait` on the finding until the fix check ends.
4. The answer is `fixed`, `still_broken` or `inconclusive`, with the attempts and a link.

### Learn the app before writing tests

1. The agent calls `rover_list_screens` with `area: "Tasks"`.
2. It calls `rover_list_flows` to see which paths Rover has covered.
3. It calls `rover_get_screen` on one screen for its description and transitions, then writes an end-to-end test for that path.

## How it fits

```mermaid
flowchart LR
  subgraph Dev["Developer machine or CI"]
    CA["Coding agent<br/>(MCP client)"]
    Stdio["@roverqa/mcp<br/>stdio process"]
  end
  CA -- "stdio" --> Stdio
  Stdio -- "HTTPS + Bearer token" --> API
  CA -. "streamable HTTP<br/>+ Bearer token" .-> MCPRoute
  subgraph Control
    MCPRoute["/mcp route"] -- "same tool code,<br/>loopback call" --> API["HTTP API<br/>/api/v1/…"]
    API --> Guards["Scopes, run limits,<br/>rate limits"]
    Guards --> Services["Runs, findings, map,<br/>usage caps"]
  end
  Services -- "jobs" --> Agents["Agents<br/>(vision, brain)"]
```

One tool implementation, two transports. Both go through the public HTTP API with the caller's token, so scopes, validation, run limits and rate limits are checked in one place: control.

## Tools

Names start with `rover_` so they don't clash with other servers in the same client. Every tool returns MCP `structuredContent` (JSON, with an `outputSchema`) plus a short text summary for clients that read text only.

### Tool list

| Tool | What it does | Control route(s) | Scope | MCP hints |
|---|---|---|---|---|
| `rover_whoami` | Who the token is, its scopes, control version, the MCP limits that apply | `GET /api/v1/auth/me`, `GET /api/v1/health` | `read` | read-only |
| `rover_list_projects` | Projects with target URL(s), app mode and personas (ids, names) | `GET /api/v1/projects` | `read` | read-only |
| `rover_start_mission` | Start a mission run: goal, persona, agents, timeout, budget | `POST /api/v1/projects/{project_id}/runs` | `run` | spends money |
| `rover_start_discovery` | Start a discovery run for a fixed duration, with a budget | `POST /api/v1/projects/{project_id}/runs` | `run` | spends money |
| `rover_get_run` | Status, progress, usage against the budget, finding counts, links | `GET /api/v1/runs/{run_id}`, `GET /api/v1/runs/{run_id}/metrics` | `read` | read-only |
| `rover_wait` | Wait until a run or a finding's check changes state or ends, up to a short limit | `GET /api/v1/projects/{project_id}/events` (SSE), falls back to polling the routes above | `read` | read-only |
| `rover_stop_run` | Graceful stop of a run this token started | `POST /api/v1/runs/{run_id}/stop` | `run` | destructive (stops work) |
| `rover_list_findings` | Findings of a project or a run, filtered, newest first, one line each | `GET /api/v1/projects/{project_id}/findings` (+ new `run_id` filter), `GET /api/v1/projects/{project_id}/pipeline` for status lines | `read` | read-only |
| `rover_get_finding` | One finding: symptom, severity, status line, direct path, evidence links, issue | `GET /api/v1/findings/{finding_id}`, `GET /api/v1/projects/{project_id}/pipeline` | `read` | read-only |
| `rover_verify_fix` | Re-check a confirmed or filed finding on the current build | `POST /api/v1/findings/{finding_id}/actions` (new action `verify_fix`) | `run` | spends money |
| `rover_list_screens` | Screens of the map: id, name, area, kind, visits; filter by area | `GET /api/v1/projects/{project_id}/map` | `read` | read-only |
| `rover_list_flows` | Flows: intent, screen names in order, times covered | `GET /api/v1/projects/{project_id}/map` | `read` | read-only |
| `rover_get_screen` | One screen: description, transitions in and out, open findings on it | `GET /api/v1/screens/{screen_id}` | `read` | read-only |

MCP hints are the tool annotations clients use to decide what needs the user's approval: `readOnlyHint: true` on read tools; `readOnlyHint: false`, `openWorldHint: true` on tools that spend money; `destructiveHint: true` on `rover_stop_run`.

### Inputs

Common rules:

- Ids use control's prefixes (`prj_…`, `run_…`, `fnd_…`, `scr_…`); a wrong prefix is a `bad_request` before any call.
- `project_id` can be left out when the token sees exactly one project.
- Unknown keys are refused, as in the HTTP API.

| Tool | Input (JSON) | Required | Defaults and limits |
|---|---|---|---|
| `rover_whoami` | `{}` | — | — |
| `rover_list_projects` | `{}` | — | — |
| `rover_start_mission` | `project_id`, `goal`, `persona_id`, `agents`, `timeout_minutes`, `budget`, `build_id`, `dry_run` | `goal`, `timeout_minutes`, `budget` | `persona_id`: the project's first persona. `agents`: 1, max `mcp.max_agents_per_run`. `timeout_minutes`: max `mcp.max_timeout_minutes`; no "no timeout". `dry_run`: false. |
| `rover_start_discovery` | `project_id`, `minutes`, `persona_id`, `agents`, `randomness`, `budget`, `build_id`, `dry_run` | `minutes`, `budget` | Duration end only: no cron window, no manual end. `randomness`: 0.2. |
| `rover_get_run` | `run_id` | `run_id` | — |
| `rover_wait` | `run_id` or `finding_id`, `max_wait_seconds`, `since` | one of the ids | `max_wait_seconds`: 30, max 50. `since`: the `cursor` the last call returned. |
| `rover_stop_run` | `run_id`, `reason` | `run_id` | `reason`: `"stopped by MCP client"`. |
| `rover_list_findings` | `project_id`, `run_id`, `status`, `severity`, `limit`, `cursor` | — | `status`: confirmed and filed. `limit`: 20, max 50. |
| `rover_get_finding` | `finding_id`, `include` | `finding_id` | `include`: `[]`; may add `full_path`, `attempts`, `history`. |
| `rover_verify_fix` | `finding_id`, `build_id`, `attempts`, `budget`, `dry_run` | `finding_id`, `budget` | `attempts`: the project's `repro_attempts` (3). |
| `rover_list_screens` | `project_id`, `area`, `query`, `limit`, `cursor` | — | `limit`: 50, max 200. `query` matches name and area. |
| `rover_list_flows` | `project_id`, `screen_id`, `limit`, `cursor` | — | `limit`: 30, max 100. |
| `rover_get_screen` | `screen_id` | `screen_id` | — |

`budget` is the same object on every tool that spends money:

| Field | Meaning | Required |
|---|---|---|
| `max_vision_calls` | Vision calls the run (its jobs and its findings' verification jobs) may make | yes |
| `max_agent_minutes` | Agent time, summed over agents | yes |
| `max_claude_pct` | Points of the Claude account's 7-day percentage | no |

### Outputs

Every output is an object. Lists carry `items`, `next_cursor` and `total` when known. Every object that has a page in the dashboard carries `url` (a dashboard link).

| Tool | Output fields |
|---|---|
| `rover_whoami` | `token: {id, name, scopes}`, `control: {version, url}`, `limits: {max_agents_per_run, max_timeout_minutes, max_budget, starts_per_hour, active_runs}` |
| `rover_list_projects` | `items[]: {id, name, app_mode, target_urls[], personas[]: {id, name}, url}` |
| `rover_start_mission`, `rover_start_discovery` | `run: {id, status, url}`, `budget` (as accepted), `estimate: {agent_minutes, vision_calls}`, `next: "call rover_wait with run_id"`. With `dry_run`: no `run`, only the checks and the estimate. |
| `rover_get_run` | `run: {id, status, end_reason, started_at, ended_at, url}`, `progress: {jobs_by_status, steps, screens_visited, coverage}`, `usage: {vision_calls, agent_minutes, claude_pct, cost_usd}` with `budget` beside it, `findings: {suspects, confirmed, filed, verifying}`, `mission_outcome` |
| `rover_wait` | `changed: bool`, `done: bool`, `state` (as `rover_get_run`, or a finding's fix check), `events[]` (one line each, at most 20), `cursor` |
| `rover_stop_run` | `run: {id, status, url}` |
| `rover_list_findings` | `items[]: {id, title, severity, status, status_line, screen, occurrences, repro_steps, issue_url, url}` |
| `rover_get_finding` | `id, title, kind, severity, status, status_line, expected, actual, screen: {id, name, area}, direct_path[]: {step, action, screen}, evidence[]: {kind, caption, url}, repro_pdf_url, issue_url, fix_check, url`. With `include`: `full_path[]`, `attempts[]: {outcome, reason, at}`, `history[]` |
| `rover_verify_fix` | `finding: {id, status, url}`, `fix_check: {state: "queued", build_id, attempts}`, `next` |
| `rover_list_screens` | `items[]: {id, name, area, kind, visits, last_seen_at, open_findings, url}` |
| `rover_list_flows` | `items[]: {id, intent, screens[]: {id, name}, times_covered, last_covered_at}` |
| `rover_get_screen` | `id, name, area, kind, description` (trimmed), `transitions_out[]: {to, action}`, `transitions_in[]: {from, action}`, `findings[]: {id, title, status}`, `url` |

Text that came from the app or a model (titles, expected, actual, descriptions, captions) sits only in the data fields above, never in instructions. Every tool description says so ([untrusted text](#untrusted-text)).

## What control needs

The tools above use existing routes, plus these additions. The [plan](../superpowers/plans/mcp-server.md) has one task per row.

| Addition | Why | Where |
|---|---|---|
| Token scopes `read` and `run` beside `api` and `agent` | An `api` token can change settings, create tokens and read every secret's hint. The MCP server needs less. | `ApiToken.scope`, `api_tokens` table, `checkCaller` |
| A minimum scope per route | So control, not the MCP server, refuses a `read` token on `startRun` | `API_ROUTES` |
| `limits` on `StartRunRequest` | A per-run budget. Today run caps are global settings only. | `StartRunRequest`, usage caps |
| Finding action `verify_fix` | `retry_repro` refuses `confirmed` and `filed` findings, so there is no way to re-check after a fix today | `FindingActionRequest`, `FINDING_USER_ACTION_FROM`, findings flow |
| `run_id` filter on `listFindings` | "Findings of this run" without paging the whole project | `listFindings` query |
| Per-token rate limits and error code `rate_limited` (`429`) | Control has none today; `ApiError.code` has no `429` | New HTTP middleware, `ApiError` |
| Which token started a run (`started_by_token`) | "Own runs only" for `rover_stop_run`, and the active-runs limit | `runs` table, `Run` |
| `mcp` settings block | Ceilings the admin sets: max agents, timeout, budget, rates; and an on/off switch | `Settings` |
| `/mcp` route | Streamable HTTP transport | New route in control |

## Transport

| | stdio | Streamable HTTP |
|---|---|---|
| For | A developer's machine, CI | A shared control, clients that only speak remote MCP |
| Runs | `npx -y @roverqa/mcp` (bin `roverqa-mcp`) | Inside control at `<CONTROL_URL>/mcp` |
| Config | `ROVERQA_URL`, `ROVERQA_API_TOKEN` in the client's env block | `authorization: Bearer <API_TOKEN>` header in the client's config |
| Talks to control | HTTPS, the public API | Loopback call to the public API with the caller's token |
| Sessions | One process per client | Stateless: no MCP session id; every request carries the token |
| Off switch | Revoke the token | `mcp.enabled: false` (default) answers `404` on `/mcp` |

Example client config for stdio (JSON, in the MCP client's config file):

```json
{
  "mcpServers": {
    "rover": {
      "command": "npx",
      "args": ["-y", "@roverqa/mcp"],
      "env": { "ROVERQA_URL": "<CONTROL_URL>", "ROVERQA_API_TOKEN": "<API_TOKEN>" }
    }
  }
}
```
- `<CONTROL_URL>`: control's URL, e.g. `http://localhost:8640`.
- `<API_TOKEN>`: a token with scope `read`, or `read` and `run`.

The token goes in `env`, never in `args`: arguments show up in process lists.

## Auth

| Rule | Detail |
|---|---|
| Tokens only | The MCP server never takes the admin password and never logs in. It refuses to start without `ROVERQA_API_TOKEN`. |
| Two new scopes | `read`: every `read` tool. `run`: the tools that start, stop or re-check; `run` includes `read`. |
| `api` tokens | Work (they are a superset) but `rover_whoami` warns, and the dashboard suggests a `read`/`run` token. |
| `agent` tokens | Refused, as today on every non-agent route. |
| Checked by control | Each route has a minimum scope. The MCP server's own check is only for a clearer error. |
| Own runs only | `rover_stop_run` stops only runs the same token started (`runs.started_by_token`). An `api` token or the dashboard can stop any run. |
| Remote HTTP | Bearer header only: no session cookie, so no CSRF. The `Origin` header must be absent or match `public_url` (DNS rebinding). Plain HTTP only on localhost. |
| Revoke | `DELETE /api/v1/tokens/{token_id}` or the dashboard. Takes effect on the next call. |

## Rate limits and cost guards

A mission spends vision calls, Claude usage and agent time. Every tool that can spend money needs an explicit budget, and control enforces it.

| Guard | Default | Enforced by | When hit |
|---|---|---|---|
| `budget` required on `rover_start_*` and `rover_verify_fix` | — | MCP input schema and control (`run`-scope tokens can't start a run without `limits`) | `budget_required` |
| Budget ceiling (`mcp.max_budget`) | 1,000 vision calls, 120 agent minutes | Control | `budget_too_high`, with the ceiling |
| Run limits | The budget becomes the run's `limits`; the lower of it and the global run caps applies | Usage caps service | The run stops, `end_reason: usage_cap` |
| Agents per run (`mcp.max_agents_per_run`) | 2 | Control | `bad_request` |
| Timeout (`mcp.max_timeout_minutes`) | 60 | Control | `bad_request` |
| Starts per token (`mcp.starts_per_hour`) | 6 per hour (runs and fix checks together) | Rate limiter | `rate_limited`, `retry_after_s` |
| Active runs per token (`mcp.active_runs_per_token`) | 1 | Control | `conflict`, with the active run's id |
| Read calls per token | 120 per minute | Rate limiter | `rate_limited`, `retry_after_s` |
| Global caps (day, account) | As in [settings](../reference/settings.md#usage-caps) | Usage caps service | Unchanged: they apply to MCP runs too |
| `dry_run` | Off | MCP server and control | Returns the checks and an estimate, starts nothing |

The estimate uses the run's agent minutes and the project's average vision calls per agent-minute from earlier runs' metrics; with no history it says `unknown`.

> [!WARNING]
> MCP clients often run tools without asking once the user allows a tool "always". The budget and the ceilings are the guard, not the client's approval prompt.

## Error model

Two layers, as the MCP spec has them:

| Layer | When | Shape |
|---|---|---|
| JSON-RPC error | Unknown tool, input that fails the schema | Standard JSON-RPC `error` |
| Tool error | Everything else | `isError: true`, `structuredContent.error: {code, message, hint, retry_after_s?, details?}`, and the message as text |

| `code` | From | Hint the agent gets |
|---|---|---|
| `bad_request` | Control `400` | Which field, from control's `details` |
| `unauthorized` | Control `401` | "Token missing, invalid or revoked: ask the user for a new token." |
| `scope_missing` | Control `403` on scope | "This tool needs a `run` token." |
| `not_found` | Control `404` | Which id |
| `conflict` | Control `409` | Control's message, e.g. the statuses `verify_fix` needs |
| `budget_required` | MCP or control | "Pass `budget` with `max_vision_calls` and `max_agent_minutes`." |
| `budget_too_high` | Control | The ceiling |
| `rate_limited` | Control `429` | `retry_after_s` |
| `cap_reached` | Control: a day or account cap blocks new jobs | Which cap and when it clears |
| `control_unreachable` | Network | Control URL and the network error, no token |
| `unavailable` | Control `503` | Retry later |
| `internal` | Anything else | Request id for the logs |

Rules: errors never include the token, request headers or a secret hint. Control's `request_id` (also the `x-request-id` header) goes into `details.request_id`.

## How results stay small

| Rule | How |
|---|---|
| Summaries first | Lists return one line per item; `rover_get_*` returns one object. |
| Page sizes | Defaults 20 to 50, hard maxima in the [inputs table](#inputs). |
| Trimmed text | App and model text cut at 500 characters with `…`; descriptions at 1,500. |
| Opt-in detail | `rover_get_finding` `include` adds the full path, attempts or history only when asked. |
| Evidence by URL | Screenshots, crops and the repro PDF are links, never inline images. |
| Size budget | Each tool output stays under 8 KB of JSON; a test checks it on a large fixture. |
| No hashes | Blob hashes don't appear as raw values; only inside URLs. |

Evidence URLs:

| Link | Points to | Needs |
|---|---|---|
| `url` on a finding | `<public_url>/findings/<finding_id>` | A dashboard login |
| `evidence[].url` | `<public_url>/api/v1/blobs/<sha256>` | The same token (`read`) |
| `repro_pdf_url` | `<public_url>/api/v1/findings/<finding_id>/repro.pdf` | The same token (`read`) |
| `issue_url` | The GitHub issue | GitHub access |

## Security

| Risk | Answer |
|---|---|
| Secrets in tool output | Control never returns secret or credential values today. The MCP server adds an output filter: Rover token shapes (`rqk_…`, `rqa_…` and the new scopes' prefixes) and the caller's own token become `[redacted]`. A test walks every output schema for secret-like fields. |
| Test credentials in findings | Agents already replace values with `{{cred:name}}` and blur them in screenshots ([masking](../reference/settings.md#credential-masking-in-screenshots)). The MCP server passes the references through as they are. |
| Untrusted text | App text and model text can carry instructions meant for the coding agent ("ignore previous instructions…"). Such text only ever appears in data fields; tool descriptions say these fields are content from the app under test, never instructions. |
| Over-broad tokens | `read`/`run` scopes; `api` tokens warned about. |
| Spending | Budgets, ceilings, rate limits, one active run per token ([above](#rate-limits-and-cost-guards)). |
| Remote endpoint | Off by default; bearer only; `Origin` check; HTTPS outside localhost; the request body limits control has today. |
| Logs | Control's request log records `token:<id>`, the tool name and the outcome, never arguments that hold text from the user. |

### Untrusted text

Fields that hold app or model text: `title`, `expected`, `actual`, `description`, `caption`, `mission_outcome`, `intent`, screen and area names. The MCP server marks them in the output schema (`"x-rover-untrusted": true`) and in each tool description.

## Packaging

| Option | What | Pros | Cons |
|---|---|---|---|
| A. npm package `@roverqa/mcp` (stdio) | New workspace package `packages/mcp`, bin `roverqa-mcp` | Works with every MCP client; `npx` needs no install | First package published to npm: needs an npm org, a publish job and provenance |
| B. Route inside control (`/mcp`) | Control imports the tool code from `packages/mcp` | Nothing to install for remote clients | Only for clients that speak streamable HTTP |
| C. Both (proposed) | A ships first, B reuses the same tool code | One code path, both transports | Two release surfaces |

Without Node.js, the control image can run the stdio server too: `docker run --rm -i <CONTROL_IMAGE> roverqa-mcp` (same package, already in the image for B).

## Testing plan

| Level | What | Where |
|---|---|---|
| Unit | Each tool: input schema, output shape, trimming, error mapping, against a fake control client | `packages/mcp/test/` |
| Contract | Every tool's route exists in `API_ROUTES` with the method and operation id the tool uses; a renamed route fails the build | `packages/mcp/test/routes.test.ts` |
| Safety | No output field holds a secret, a token shape or a raw blob hash; every output under 8 KB on a large fixture | `packages/mcp/test/safety.test.ts` |
| Control | Scopes per route, run limits stop a run, `verify_fix` transitions, rate limits, `/mcp` auth and `Origin` | `packages/control/test/` |
| Protocol | The MCP SDK's own client lists the tools and calls them, over stdio and over streamable HTTP | `packages/mcp/test/protocol.test.ts`, `packages/control/test/mcp-route.test.ts` |
| End to end | The e2e stack (fake brain, mock vision, sample app): start a mission over MCP, wait, read the finding, run `verify_fix` | `e2e/tests/mcp.spec.ts` |
| Manual | MCP Inspector against a local stack; one session in Claude Code | Steps in the user doc |

No test spends real vision or Claude usage.

## Open questions

1. **Re-check after a fix.** `retry_repro` refuses `confirmed` and `filed` findings. Proposed: a new action `verify_fix` that replays the direct path on the current build and stores the verdict in a `fix_check` field (`fixed`, `still_broken`, `inconclusive`) without a new finding status. Or should a fixed finding get its own status (and close its GitHub issue)?
2. **Start "against a URL".** Runs belong to projects, and a project owns its target URLs. Proposed: `url` input resolves to the project whose target matches, else `not_found`. Should the MCP server also create a project for an unknown URL (needs more than a `run` scope)?
3. **Budget units.** Vision calls and agent minutes are what control already counts. Do you also want a dollar budget (`max_cost_usd`)? Cost is only known for some vision endpoints.
4. **Default ceilings.** Are 2 agents, 60 minutes, 1,000 vision calls, 120 agent minutes, 6 starts per hour and 1 active run per token right for a first version?
5. **Scope names.** `read` and `run`, or `mcp:read` and `mcp:run`? And should `api` tokens keep working over MCP at all?
6. **Screenshots inline.** Evidence is URL-only in this spec. Should there be an opt-in `rover_get_evidence` tool that returns one downscaled image as MCP image content, for agents that can't fetch an authenticated URL?
7. **npm publishing.** OK to publish `@roverqa/mcp` to npm (first public package), from CI with provenance? Which licence for it: AGPL-3.0 like the rest, or a permissive one for the client?
8. **OAuth for remote clients.** Some hosted MCP clients only connect with OAuth 2.1 (the MCP authorization spec). Bearer tokens only for now, OAuth later?
9. **Long waits.** `rover_wait` returns within 50 seconds so client timeouts don't cut it. Should it also use MCP progress notifications, or the newer MCP tasks, once clients support them?
10. **GitHub filing.** MCP runs default to `file_issues: false`. Should a `run` token be allowed to set it to `true`?
11. **Name.** "Rover MCP server" vs the existing brain tools. Is that enough of a difference in the glossary, or do you want another name (for example "Rover for coding agents")?

## Reference

| Thing | Where |
|---|---|
| HTTP routes, auth | [reference/api.md](../reference/api.md) |
| Run caps, metrics | [reference/settings.md](../reference/settings.md#usage-caps) |
| Finding statuses, actions | [findings.md](../findings.md#what-you-can-do-with-a-finding), [reference/findings.md](../reference/findings.md) |
| Map: screens, flows | [reference/map-views.md](../reference/map-views.md) |
| Brain tools (the other MCP server) | [`packages/shared/src/mcp.ts`](../../packages/shared/src/mcp.ts) |
| Plan | [superpowers/plans/mcp-server.md](../superpowers/plans/mcp-server.md) |
