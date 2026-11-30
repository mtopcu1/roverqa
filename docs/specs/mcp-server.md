# Rover MCP server: spec

A proposal for M2: an MCP server so coding agents (Claude Code, Cursor and other MCP clients) can use Rover. The agent starts a mission or discovery run with the personas the user picked and waits for results. It reads findings with evidence and repro steps, re-checks a finding after a fix, reads the map and manages personas. For the maintainer to review; nothing here is built yet. The task list is in [the implementation plan](../superpowers/plans/mcp-server.md).

> [!NOTE]
> Status: **Deferred: draft input for after the Rave and VADE specs; not scheduled.** `verify_fix`, the finding fields and the map change with those contracts, so this page waits for them ([what has to be true before building](#what-has-to-be-true-before-building)). It is v2 of the draft (replaces PR #732), proposes defaults and lists [open questions](#open-questions). It adds no decision file.

> [!WARNING]
> Not to be confused with the **brain tools**: the MCP server inside every agent (`roverqa-agent mcp`, [`packages/shared/src/mcp.ts`](../../packages/shared/src/mcp.ts)) that the brain uses to drive one agent. This spec is a second, separate MCP server that talks to **control**, for coding agents outside Rover. Proposed name in the docs: **Rover for coding agents** ([Q12](#open-questions)).

## What changed since v1

| Topic | v1 | v2 |
|---|---|---|
| Tools | 13 tools, one per job (`rover_start_mission`, `rover_wait`, `rover_list_screens`, …) | 9 core tools with an `action` or `what` input; 3 host tools in an opt-in group (phase 2) |
| Personas | Selectable by id only | `rover_personas`: list, get, save, delete, suggest; new scope `personas` |
| Start shape | One persona, `agents` count | `runs: [{persona_id, agents}]`, the Launch panel's fleet lines |
| Missing choices | The server picked defaults | `input_required` result, or an MCP elicitation form |
| Cost | Required `budget`, ceilings, per-run limits | A `usage` block with an estimate and warnings; enforcement is [later](#cost-guard-later) |
| Scopes | `read`, `run` | `read`, `run`, `personas`, `hosts` |
| Guided flows | None | MCP prompts: "write a persona", "set up a Rover host" |

## What has to be true before building

Nothing here is built until all of these hold:

| # | Condition | Why |
|---|---|---|
| 1 | The Rave plan names its verdict and plan contract. `verify_fix` passes a finding in and returns the verdict with its reason. The failed-replay and frame-pair rules belong to Rave, not to this server | `rover_verify_fix`, `fix_check` and the T7 task follow that contract instead of the shape proposed here |
| 2 | The VADE map contract is settled | `rover_map` and the screen and flow fields in `rover_findings` follow it |
| 3 | Token scopes `read` and `run` exist in control | Every tool's access rule depends on them (T1, T2 in the plan) |

How the rework touches each part:

| Part | Affected by the Rave and VADE rework |
|---|---|
| `rover_verify_fix`, the fix check in `rover_run` | Yes: Rave's verdict contract |
| `rover_findings` (finding fields, direct path, evidence) | Yes: Rave and VADE |
| `rover_map` | Yes: VADE map contract |
| `rover_personas` and the "write a persona" prompt | **No**: unaffected |
| Host group (`rover_host_preflight`, `rover_host_join`, `rover_host_status`) and the "set up a Rover host" prompt | **No**: unaffected |
| `rover_whoami`, `rover_projects`, `rover_start`, `rover_stop`, usage warnings | No, beyond the scopes in condition 3 |

## Goals

| # | Goal |
|---|---|
| G1 | A coding agent can start a **mission** or a **discovery** run with the personas and agent counts its user chose. |
| G2 | When the user hasn't said which personas or how many agents, the agent asks before anything starts. |
| G3 | It can wait for a run or a fix check without holding a long connection open. |
| G4 | It can read findings: summary, expected vs actual, severity, direct repro path, evidence links, issue link. |
| G5 | It can ask Rover to re-check a finding after a fix, and read the verdict. |
| G6 | It can read the map, to know what Rover has seen. |
| G7 | It can list, read, write and draft personas, with a scope of their own. |
| G8 | Every start shows what the run is likely to use and how close the account is to its caps. |
| G9 | Few tools, small schemas, small outputs: the tool list stays cheap in the client's context. |
| G10 | Safe by default: scoped tokens, rate limits, one active run per token, no secrets, nothing executed on the user's machine. |

## Non-goals

| Not in scope | Why |
|---|---|
| Admin: settings, secrets, tokens, vision endpoints, usage caps | The dashboard and the HTTP API cover it. An agent that can change caps can remove its own guard rails. |
| Budgets per run or per token | A product feature for control, not for MCP alone. Sketched in [Cost guard later](#cost-guard-later). |
| Map corrections (merge, split, rename), review queue answers | Judgment calls for a person in the dashboard. |
| Filing GitHub issues from the MCP server | Filing stays a human or project-policy step. Runs started over MCP use `file_issues: false`. |
| Installing or running anything on the user's machine | The host tools return commands; the coding agent runs them with the user's approval ([host group](#host-group-phase-2)). |
| Live feed streaming, screenshots inline by default | Too large for an agent's context. Evidence goes by URL ([small results](#how-results-stay-small)). |
| Replacing the brain tools | Different user, different server. Nothing in the agent changes. |
| Logging in with the admin password | Tokens only ([auth](#auth)). |

## Users

| User | Where the coding agent runs | Transport |
|---|---|---|
| A developer on their laptop | Claude Code, Cursor or another MCP client, next to their code | stdio (`npx`) |
| A CI job | Headless Claude Code (or another agent) in a pipeline | stdio in the job, or remote HTTP |
| A team with a shared control | Any MCP client that supports remote servers | Streamable HTTP on control |

## Example sessions

### Check a change before pushing

1. The developer asks: "Have Rover try to break task filtering on the staging build."
2. The agent calls `rover_projects` and picks the project whose target URL is staging.
3. It calls `rover_start` with `mode: "mission"` and the goal, but no `runs`. The result is `input_required`: the cast with taglines and habits, the default (one agent as the first persona) and the limits.
4. The agent asks: "Which personas, and how many agents each? Default: 1 agent as Walter (78 · Tech novice)." The developer answers "Max and Jayden, one each".
5. It calls `rover_start` again with `runs: [{persona_id: "per_saboteur", agents: 1}, {persona_id: "per_teen", agents: 1}]`. The result has the run, an estimate and a warning: "this run is about 40 % of today's remaining vision calls cap".
6. It calls `rover_run` with `wait: true`, again and again, until `done: true`.
7. It calls `rover_findings` for the run, then `rover_findings` with the confirmed finding's id, fixes the bug.

### Re-check a finding after a fix

1. The developer deploys the fix and asks: "Is `fnd_…` fixed?"
2. The agent calls `rover_verify_fix` with the finding id and the new `build_id`.
3. It calls `rover_run` with `finding_id` and `wait: true` until the fix check ends.
4. The answer is `fixed`, `still_broken` or `inconclusive`, with the attempts and a link.

### Add a persona for a new feature

1. The developer asks: "Add a persona that only uses the app with a screen reader-like keyboard flow and a German locale."
2. The agent calls `rover_personas` with `action: "suggest"` and the description. It gets a draft (prompt, habits, viewport, locale) and saves nothing.
3. It shows the draft, the developer changes one habit, and the agent calls `action: "save"` with a `personas` token.
4. The dashboard shows the persona with "Last edited by token `ci-agent`".

### Learn the app before writing tests

1. The agent calls `rover_map` with `what: "screens"` and `area: "Tasks"`.
2. It calls `what: "flows"` to see which paths Rover has covered.
3. It calls `what: "screen"` on one screen for its description and transitions, then writes an end-to-end test for that path.

## How it fits

```mermaid
flowchart LR
  subgraph Dev["Developer machine or CI"]
    CA["Coding agent<br/>(MCP client)"]
    Stdio["roverqa-mcp<br/>stdio process"]
    Shell["Agent's own shell<br/>(user approves)"]
  end
  CA -- "stdio: tools, prompts" --> Stdio
  CA -. "runs returned commands<br/>(host group only)" .-> Shell
  Stdio -- "HTTPS + Bearer token" --> API
  CA -. "streamable HTTP<br/>+ Bearer token" .-> MCPRoute
  subgraph Control
    MCPRoute["/mcp route"] -- "same tool code,<br/>loopback call" --> API["HTTP API<br/>/api/v1/…"]
    API --> Guards["Scopes, MCP limits,<br/>rate limits"]
    Guards --> Services["Runs, findings, map,<br/>personas, usage, hosts"]
  end
  Services -- "jobs" --> Agents["Agents<br/>(vision, brain)"]
```

One tool implementation, two transports. Both go through the public HTTP API with the caller's token, so scopes, validation, MCP limits and rate limits are checked in one place: control. The MCP server itself starts no process and writes no file.

## Tool design

### Why fewer tools

| Reason | Effect |
|---|---|
| Every tool's schema sits in the client's context on every turn | 21 tools cost context even when unused |
| Models pick worse as the tool list grows | Similar names (`rover_get_run`, `rover_wait`) get mixed up |
| Some clients cap the total number of tools across all servers | Rover would crowd out the user's other servers |

### Rules

| Rule | How |
|---|---|
| About 9 core tools | Hard limit: the core stays at or below 10 tools; a test checks it. |
| One input picks the job | `action` (`rover_personas`), `mode` (`rover_start`), `what` (`rover_map`), or an id (`rover_projects`, `rover_findings`). |
| Tidy schemas | Each tool's input is a discriminated union on that field, so each action shows only its own fields. |
| Short descriptions | At most 500 characters, one example per action in the description, then "ask the user first when they haven't said" where it applies. |
| Fields per action | Listed in the tool's table below and in the schema. |
| Hidden when not allowed | `tools/list` shows only what the token can call, and cuts the `action` enum to the allowed actions ([scopes](#which-tools-a-token-sees)). |
| Toolsets | `--toolsets core` (default) or `--toolsets core,host`. Over `/mcp`: the `toolsets` query parameter. |
| Size check | The serialized `tools/list` for a token with every scope stays under 16 KB for `core` (about 4,000 tokens); a test checks it. |

Every tool returns MCP `structuredContent` (JSON, with an `outputSchema`) plus a short text summary for clients that read text only. Names start with `rover_` so they don't clash with other servers.

### Tool list

| Tool | Group | What it does | Control route(s) | MCP hints |
|---|---|---|---|---|
| `rover_whoami` | core | Who the token is, its scopes, toolsets, control version, the MCP limits | `GET /auth/me` (extended), `GET /health` | read-only |
| `rover_projects` | core | Projects with target URLs, app mode, cast size; one project in full with `project_id` | `GET /projects`, `GET /projects/{project_id}`, `GET /projects/{project_id}/app-instances` | read-only |
| `rover_start` | core | Start a mission or discovery run from fleet lines; `dry_run` plans only | `POST /projects/{project_id}/runs`, plus the usage routes for the estimate | spends money |
| `rover_run` | core | Status, progress, usage so far; `wait: true` waits on a run or a finding's fix check | `GET /runs/{run_id}`, `GET /runs/{run_id}/metrics`, `GET /projects/{project_id}/events` (SSE), `GET /findings/{finding_id}` | read-only |
| `rover_stop` | core | Graceful stop of a run this token started | `POST /runs/{run_id}/stop` | destructive (stops work) |
| `rover_findings` | core | Findings of a project or a run, one line each; one finding in full with `finding_id` | `GET /projects/{project_id}/findings` (+ new `run_id` filter), `GET /findings/{finding_id}`, `GET /projects/{project_id}/pipeline` | read-only |
| `rover_verify_fix` | core | Re-check a confirmed or filed finding on the current build | `POST /findings/{finding_id}/actions` (new action `verify_fix`) | spends money |
| `rover_map` | core | Screens, flows, or one screen | `GET /projects/{project_id}/map`, `GET /screens/{screen_id}` | read-only |
| `rover_personas` | core | List, get, save, delete or draft personas | `GET /projects/{project_id}`, `GET …/persona-stats`, `PUT`/`DELETE …/personas/{persona_id}`, new `POST …/personas/suggest` | read-only for list, get, suggest; writes for save, delete |
| `rover_host_preflight` | host (phase 2) | Read-only checks of the machine the stdio server runs on | `GET /health` (reachability and clock) | read-only |
| `rover_host_join` | host (phase 2) | Create a host and a join token; return the join command, never run it | `POST /hosts` | writes |
| `rover_host_status` | host (phase 2) | Wait until the host is online and healthy, or say what is wrong | `GET /hosts/{host_id}` | read-only |

All routes are under `/api/v1`. MCP hints are the tool annotations clients use to decide what needs the user's approval: `readOnlyHint: true` on read tools; `readOnlyHint: false`, `openWorldHint: true` on tools that spend money; `destructiveHint: true` on `rover_stop` and on `rover_personas` (because of `delete`).

### Which tools a token sees

| Tool, action | `read` | `run` | `personas` | `hosts` |
|---|---|---|---|---|
| `rover_whoami`, `rover_projects`, `rover_run`, `rover_findings`, `rover_map` | ✓ | ✓ | ✓ | ✓ |
| `rover_personas`: `list`, `get`, `suggest` | ✓ | ✓ | ✓ | ✓ |
| `rover_personas`: `save`, `delete` | — | — | ✓ | — |
| `rover_start`, `rover_stop`, `rover_verify_fix` | — | ✓ | — | — |
| `rover_host_preflight` (host toolset) | ✓ | ✓ | ✓ | ✓ |
| `rover_host_join`, `rover_host_status` (host toolset) | — | — | — | ✓ |

- A token holds a set of scopes, e.g. `["run", "personas"]`. Every scope includes `read`.
- A `read` token sees 6 core tools; a `run` token 9 core tools, with `rover_personas` cut to `list`, `get`, `suggest`.
- The MCP server reads the scopes once at start (stdio) or per request (`/mcp`). Control still checks every call: hiding a tool is for the model's sake, not a guard.

## Tools in detail

Common rules:

- Ids use control's prefixes (`prj_…`, `run_…`, `fnd_…`, `scr_…`, `per_…`, `hst_…`); a wrong prefix is a `bad_request` before any call.
- `project_id` can be left out when the token sees exactly one project.
- Unknown keys are refused, as in the HTTP API.

### `rover_whoami` and `rover_projects`

| Tool | Input | Output |
|---|---|---|
| `rover_whoami` | `{}` | `token: {id, name, scopes}`, `toolsets`, `control: {version, url}`, `limits: {max_agents_per_run, max_timeout_minutes, starts_per_hour, active_runs_per_token, reads_per_minute}` |
| `rover_projects` | `{}` | `items[]: {id, name, app_mode, target_urls[], personas: <count>, url}` |
| `rover_projects` | `{project_id}` | `project: {id, name, app_mode, target_urls[], app_instances: <count>, default_persona: {id, name, tagline}, personas[]: {id, name, tagline}, recent_runs[]: {id, status, started_at}, url}` |

The **default persona** is the project's first persona, as the Launch sheet uses it today.

### `rover_start`

Starts a mission or a discovery run. Fleet lines have the shape the Launch panel and `POST /projects/{project_id}/runs` use: one line per persona, a count of agents each.

| Field | Applies to | Required | Default and limits |
|---|---|---|---|
| `mode` | both | yes | `mission` or `discovery` |
| `project_id` | both | when the token sees more than one project | — |
| `goal` | `mission` | yes | Plain text, e.g. "try to break filtering on the task list" |
| `timeout_minutes` | `mission` | no | Control's default (30), at most `mcp.max_timeout_minutes`; no "no timeout" |
| `minutes` | `discovery` | yes | At most `mcp.max_timeout_minutes`. Duration end only: no cron window, no manual end |
| `randomness` | `discovery` | no | 0.2 |
| `runs` | both | no (see below) | `[{persona_id, agents}]`, or the string `"default"` |
| `build_id` | both | no | `null` |
| `dry_run` | both | no | `false` |

How `runs` is read:

| `runs` | Result |
|---|---|
| Left out, client has no elicitation | `input_required` ([asking the user](#asking-the-user)) |
| Left out, client supports elicitation | A form; the answers become `runs` |
| A line without `agents`, or `[]` | `input_required` |
| `"default"` | One line, one agent, the default persona. The agent sends it only when the user said "the default" or "you pick" |
| `[{persona_id, agents}, …]` | One `FleetEntry` per line (`count` = `agents`) |

Limits that apply however many agents are asked for:

| Limit | Default | When exceeded |
|---|---|---|
| `mcp.max_agents_per_run`: the sum of `agents` over all lines | 2 | `bad_request` naming the limit, before anything starts |
| Host slots: free agent slots on online hosts | as configured | The run starts; extra jobs wait in the queue. The result says how many wait and why |
| App instances: one agent per app instance ([one app per agent](../app-modes.md#one-app-per-agent)) | the project's instances | The run starts; extra jobs wait. The result says so |
| Global usage caps ([settings](../reference/settings.md#usage-caps)) | as configured | Unchanged: they apply to MCP runs too. A paused fleet is a warning, not an error |

Examples:

| Case | Input |
|---|---|
| Mission, user picked personas | `{"mode": "mission", "goal": "try to break task filtering", "runs": [{"persona_id": "per_saboteur", "agents": 1}, {"persona_id": "per_teen", "agents": 1}]}` |
| Discovery, user said "the default" | `{"mode": "discovery", "minutes": 20, "runs": "default"}` |
| Plan only | `{"mode": "mission", "goal": "check the export", "runs": [{"persona_id": "per_owner", "agents": 1}], "dry_run": true}` |

Output:

| Field | Content |
|---|---|
| `status` | `started`, `planned` (dry run), `input_required` or `cancelled_by_user` |
| `run` | `{id, status, url}`; missing for `planned` |
| `plan` | `{mode, goal or minutes, timeout_minutes, runs[]: {persona_id, name, agents}, file_issues: false}` |
| `queue` | `{agents: 2, can_start_now: 1, waiting: 1, reason: "1 free host slot"}` |
| `usage` | The [usage block](#usage-and-warnings) |
| `next` | "call rover_run with run_id and wait: true" |

### `rover_run`

| Field | Applies to | Default and limits |
|---|---|---|
| `run_id` or `finding_id` | one of them | `finding_id` reads or waits on that finding's fix check |
| `wait` | both | `false`: return now. `true`: return when the state changes or ends, or at `max_wait_seconds` |
| `max_wait_seconds` | `wait: true` | 30, at most 50 |
| `since` | `wait: true` | The `cursor` the last call returned |

| Case | Input |
|---|---|
| Status now | `{"run_id": "run_…"}` |
| Wait on a run | `{"run_id": "run_…", "wait": true, "max_wait_seconds": 50}` |
| Wait on a fix check | `{"finding_id": "fnd_…", "wait": true}` |

Output: `run: {id, status, end_reason, started_at, ended_at, url}`, `progress: {jobs_by_status, queued_because, steps, screens_visited, coverage}`, `usage: {vision_calls, agent_minutes, claude_pct, cost_usd, warnings[]}`, `findings: {suspects, confirmed, filed, verifying}`, `mission_outcome`. With `wait`: also `changed`, `done`, `events[]` (one line each, at most 20) and `cursor`. With `finding_id`: `fix_check` instead of `run`.

### `rover_stop`

| Input | Output |
|---|---|
| `{"run_id": "run_…", "reason": "found what I needed"}`; `reason` defaults to `"stopped by MCP client"` | `run: {id, status, url}` |

Only runs the same token started ([auth](#auth)).

### `rover_findings`

| Field | Applies to | Default and limits |
|---|---|---|
| `project_id`, `run_id`, `status`, `severity`, `limit`, `cursor` | list (no `finding_id`) | `status`: confirmed and filed. `limit`: 20, at most 50 |
| `finding_id` | one finding | — |
| `include[]` | one finding | `[]`; may add `full_path`, `attempts`, `history` |

| Case | Input |
|---|---|
| Findings of a run | `{"run_id": "run_…"}` |
| One finding | `{"finding_id": "fnd_…"}` |
| One finding with attempts | `{"finding_id": "fnd_…", "include": ["attempts"]}` |

Output, list: `items[]: {id, title, severity, status, status_line, screen, persona, occurrences, issue_url, url}`. One finding: `id, title, kind, severity, status, status_line, expected, actual, screen: {id, name, area}, persona: {id, name}, direct_path[]: {step, action, screen}, evidence[]: {kind, caption, url}, repro_pdf_url, issue_url, fix_check, url`, plus what `include` asked for.

### `rover_verify_fix`

| Input | Output |
|---|---|
| `{"finding_id": "fnd_…", "build_id": "<BUILD>", "attempts": 3, "dry_run": false}`; `attempts` defaults to the project's `repro_attempts` | `finding: {id, status, url}`, `fix_check: {state: "queued", build_id, attempts}`, `usage`, `next` |

- `<BUILD>`: the build id of the deployed fix, as the developer's pipeline names it.

### `rover_map`

| `what` | Other fields | Example | Output |
|---|---|---|---|
| `screens` | `project_id`, `area`, `query`, `limit` (50, at most 200), `cursor` | `{"what": "screens", "area": "Tasks"}` | `items[]: {id, name, area, kind, visits, last_seen_at, open_findings, url}` |
| `flows` | `project_id`, `screen_id`, `limit` (30, at most 100), `cursor` | `{"what": "flows"}` | `items[]: {id, intent, screens[]: {id, name}, times_covered, last_covered_at}` |
| `screen` | `screen_id` (required) | `{"what": "screen", "screen_id": "scr_…"}` | `id, name, area, kind, description` (trimmed), `transitions_out[]`, `transitions_in[]`, `findings[]`, `url` |

### `rover_personas`

A persona is a prompt for the brain plus habits ([personas](../personas.md)). Today it has `name`, `system_prompt`, `hints`, `viewport`, `act_granularity`, `locale`, `timezone`, `brain_model`, `avatar` and `tagline` (`Persona` in [`packages/shared/src/config.ts`](../../packages/shared/src/config.ts)).

| `action` | Scope | Fields | Example | Output |
|---|---|---|---|---|
| `list` | `read` | `project_id` | `{"action": "list"}` | `items[]: {id, name, tagline, habits[], viewport, style, stats: {runs, bugs_found, last_run_at, running}, last_edited_by}`, `default_persona_id` |
| `get` | `read` | `persona_id` | `{"action": "get", "persona_id": "per_teen"}` | The full persona, prompt included, plus `stats`, `last_edited: {by, at}` |
| `suggest` | `read` | `description`, `based_on` (a persona id, optional) | `{"action": "suggest", "description": "a nurse on night shift, one hand free, phone only"}` | `draft` (a full persona without `id`), `notes[]` (what was guessed, e.g. the viewport). Saves nothing |
| `save` | `personas` | `persona` (fields as above), `persona_id` (to update), `if_updated_at` | `{"action": "save", "persona": {"name": "Lena", "tagline": "34 · Night nurse", "system_prompt": "…", "hints": ["uses one hand"]}}` | `persona`, `changed[]` (field names), `created: bool` |
| `delete` | `personas` | `persona_id` | `{"action": "delete", "persona_id": "per_…"}` | `deleted: true`, `findings_kept: <count>` |

- `style` is `act_granularity` in plain words: `coarse` = Explorer, `fine` = Adversarial. `habits` are the `hints`.
- `save` on an existing persona merges: fields left out keep their value. A new persona takes the defaults of [What a persona has](../personas.md#what-a-persona-has).
- `if_updated_at`: when the persona changed since that time, `save` answers `conflict`, so two editors don't overwrite each other.
- `suggest` asks control's brain once and counts as usage ([Q7](#open-questions)).

**A persona change never alters old findings.** Findings keep their text, evidence and `persona_id`. Control keeps the persona's name and revision on each job at assignment. So an old finding still shows who found it after an edit or a delete ([what control needs](#what-control-needs)).

## Asking the user

Tools can't question the user. Two ways around it:

| Client | What happens |
|---|---|
| Supports MCP elicitation | `rover_start` sends `elicitation/create` with a form: one checkbox per persona (title: name · tagline), one agent count per checked persona, the limit in the description. Accept → the run starts with those lines. Decline or cancel → `cancelled_by_user`, nothing starts. |
| No elicitation | `rover_start` returns `status: "input_required"`, not an error, with the choices and a one-line question for the agent to ask. |

```mermaid
sequenceDiagram
  participant U as User
  participant CA as Coding agent
  participant M as Rover MCP server
  participant C as Control
  CA->>M: rover_start {mode, goal} (no runs)
  M->>C: project, personas, stats, usage
  alt client supports elicitation
    M->>CA: elicitation/create (persona checkboxes, agent counts)
    CA->>U: form
    U-->>CA: picks
    CA-->>M: accept {…}
  else no elicitation
    M-->>CA: input_required {ask_user, choices}
    CA->>U: "Which personas, how many agents each?"
    U-->>CA: answer
    CA->>M: rover_start {mode, goal, runs}
  end
  M->>C: POST /projects/{id}/runs
  M-->>CA: started {run, queue, usage}
```

The `input_required` result:

```json
{
  "status": "input_required",
  "missing": ["runs"],
  "ask_user": "Which personas should Rover use, and how many agents each? Default: 1 agent as Walter (78 · Tech novice). At most 2 agents in total.",
  "choices": {
    "personas": [
      { "id": "per_grandpa", "name": "Walter", "tagline": "78 · Tech novice", "style": "Explorer", "habits": ["Double-clicks links", "Ignores icon-only buttons"] },
      { "id": "per_saboteur", "name": "Max", "tagline": "27 · Saboteur", "style": "Adversarial", "habits": ["Pastes 10,000 characters", "Double submits"] }
    ],
    "default": [{ "persona_id": "per_grandpa", "agents": 1 }],
    "limits": { "max_agents_per_run": 2, "free_slots_now": 1, "app_instances": 1 }
  },
  "usage": { "estimate": { "agent_minutes": 30, "vision_calls": 420 }, "warnings": [] }
}
```

The `rover_start` description says: "Ask the user which personas and how many agents when they haven't said. Send `runs: \"default\"` only when they said the default is fine." `dry_run: true` returns the final plan and the usage estimate, and starts nothing.

## Usage and warnings

There is no budget in this version. Every `rover_start` and `rover_verify_fix` returns a `usage` block built from what control already measures. `dry_run` returns the same without starting anything; `rover_run` reports usage so far.

| Part | Fields | From |
|---|---|---|
| `estimate` | `agent_minutes` (agents × timeout or minutes), `vision_calls` (agent minutes × the project's average vision calls per agent-minute in its last 5 runs, or `"unknown"` without history), `basis` (one line) | `GET /projects/{project_id}/run-metrics` |
| `now.today` | Vision calls, agent hours, Claude points used today (UTC day) | `GET /usage/caps` (`day`) |
| `now.account` | 7-day and 5-hour percent of the Claude account | `GET /usage/caps` (`account`) |
| `now.forecast` | 7-day percent per hour, when the pause cap is reached at this rate | `GET /usage/summary` (`forecast`) |
| `now.caps` | Each set global cap: limit, used, percent used; `state` (`ok`, `no_new_jobs`, `paused`) | `GET /usage/caps`, Settings → usage caps |
| `warnings[]` | `{code, message}` | The MCP server, from the parts above |

| Warning `code` | When (proposed thresholds) | Example message |
|---|---|---|
| `large_share_of_day_cap` | The estimate is 25 % or more of what a day cap has left | "This run is about 40 % of today's remaining vision calls cap." |
| `account_near_weekly` | The 7-day percent is at 80 % of `pause_fleet_seven_day_pct` or more | "The account is at 85 % of its weekly limit." |
| `forecast_cap_soon` | The forecast reaches the pause cap within 24 hours | "At this rate the fleet pauses in about 6 hours." |
| `fleet_paused` | Cap state is `paused` or `no_new_jobs` | "A day cap is reached: jobs wait until 00:00 UTC." |
| `no_history` | The project has no finished runs | "No history: cost unknown." |
| `run_cap_applies` | A global per-run cap is set | "Runs stop at 500 vision calls (global run cap)." |

The global caps in **Settings** keep applying to MCP runs, unchanged.

## Host group (phase 2)

Off by default. Turned on with `--toolsets core,host`; built after the core, in its own tasks. For a developer who wants to add their machine as an [agent host](../agent-hosts.md) from their coding agent.

> [!WARNING]
> **Design rule:** the MCP server never installs or runs anything on the machine. It reads, and it returns commands as text. The coding agent runs them in its own shell, where the user approves each one.

| Tool | Input | What it does | Output |
|---|---|---|---|
| `rover_host_preflight` | `{}` | Reads only: Node's `os` module, free disk (`statfs`), the Docker socket's ping and info endpoints. Also a short bind test on any port the app mode needs, and HTTPS `GET` to control's `/health` and the image registry. Starts no process, writes no file. stdio only: over `/mcp` it would check control's own machine, so it is not listed there | `checks[]: {check, status: ok\|warn\|fail, detail, fix}`. `fix` is the exact command for this OS, or a download link |
| `rover_host_join` | `{name, max_agents}` | Creates the host and a single-use join token (60 minutes), as **+ Add host** does | `host: {id, name, status}`, `command` (the `docker run …` line), `expires_at`, `warning` that the command holds a secret |
| `rover_host_status` | `{host_id, wait, max_wait_seconds}` | Waits until the host is `online` and its doctor is green, else says what is wrong | `host: {id, status, slots, version}`, `problems[]: {problem, fix}` |

Checks in `rover_host_preflight`:

| Check | Fails when | Fix it returns |
|---|---|---|
| Docker present and running | No socket, or the ping fails | Install link for this OS, or the command that starts Docker |
| Docker version | Older than 24 | Upgrade link |
| CPU architecture | Not `amd64` or `arm64` | Which images exist |
| Free disk | Under 10 GB | `docker system prune` and where to look |
| Free memory | Under 2 GB per agent slot asked for | Lower `max_agents` |
| Control reachable | `/health` fails from this machine | The URL tried, firewall and VPN hints |
| Control's public URL | It is `localhost` or `127.0.0.1` | Set `ROVERQA_PUBLIC_URL` on the control machine ([how](../agent-hosts.md#before-you-start)) |
| Clock | More than 30 seconds off control's `Date` header | The OS's time sync command |
| Image registry reachable | `GET` to the registry fails | The registry host to allow |
| OS | Not Linux, macOS or Windows with WSL 2 | What is supported |

Problems `rover_host_status` names: host still `pending` after 2 minutes (the command did not run, or a firewall blocks the way to control). Also Docker unreachable from the supervisor, wrong public URL in the command, no agent image set, clock drift, doctor failures. Each comes with the fix control already shows on the host (`problem.fix`).

## Prompts

MCP prompts (`prompts/list`, `prompts/get`) are guided flows the user picks in the client, not tools. They add nothing to the tool list.

| Prompt | Group | Arguments | Steps it gives the agent |
|---|---|---|---|
| `rover_write_persona` | core | `project_id`, `description` | List the cast so the new persona differs, call `suggest`, show the draft, change it with the user, `save` (needs a `personas` token), check it with a `dry_run` start |
| `rover_setup_host` | host | `name`, `max_agents` | 1. `rover_host_preflight`, fix each failure with the user's approval. 2. `rover_host_join`, show the command, run it with approval. 3. `rover_host_status` with `wait`. 4. A smoke mission: `rover_start` with 1 agent, 5 minutes |

## What control needs

The tools use existing routes, plus these additions. The [plan](../superpowers/plans/mcp-server.md) has one task per row.

| Addition | Why | Where |
|---|---|---|
| Token scopes `read`, `run`, `personas`, `hosts`, as a set per token, beside `api` and `agent` | An `api` token can change settings, create tokens and read every secret's hint. The MCP server needs less | `ApiToken`, `CreateTokenRequest`, `api_tokens` table, `checkCaller` |
| A minimum scope per route | So control, not the MCP server, refuses a `read` token on `startRun` or `putPersona` | `API_ROUTES` |
| `mcp` settings block | Admin-set limits of the MCP feature: on/off for `/mcp`, max agents per run, max timeout, starts per hour, active runs per token, reads per minute | `Settings` |
| `GET /auth/me` for scoped tokens: the token's id, name, scopes and the `mcp` limits | `rover_whoami` without giving `read` tokens the whole settings | `Me` |
| Who started a run (`started_by_token`) and the MCP start checks | "Own runs only" for `rover_stop`, one active run per token, the agent and timeout limits for tokens with `run` scope | `runs` table, `Run`, `Runs.startRun` |
| Per-token rate limits and error code `rate_limited` (`429`) | Control has none today; `ApiError.code` has no `429` | New HTTP middleware, `ApiError` |
| Finding action `verify_fix` | `retry_repro` refuses `confirmed` and `filed` findings, so there is no way to re-check after a fix today | `FindingActionRequest`, `FINDING_USER_ACTION_FROM`, findings flow |
| `run_id` filter on `listFindings` | "Findings of this run" without paging the whole project | `listFindings` query |
| Persona last editor: `updated_at`, `updated_by: {via: session \| token, token_id, token_name}` | Shows who changed a prompt that steers the agents | `Persona`, `putPersona`, project history event, persona card in the dashboard |
| `if_updated_at` on `putPersona` | Two editors don't overwrite each other | `putPersona` (`409` on a newer persona) |
| Length caps for persona text written by tokens | A prompt is a prompt; keep it short and reviewable (proposed: `system_prompt` 2,000 characters, 20 habits of 200) | `Persona` validation for token callers |
| Persona name and revision on each job | Old findings still show who found them after an edit or a delete | `jobs` table, `Job` |
| `POST /projects/{project_id}/personas/suggest` | `suggest`: description in, draft out, saves nothing | New route, one brain call, usage recorded |
| `/mcp` route | Streamable HTTP transport | New route in control |
| Phase 2: `hosts` scope on `createHost`, `getHost`, `createHostJoinToken`; host clock offset | `rover_host_join` and `rover_host_status`; clock drift as a named problem | `API_ROUTES`, host hello message, `Host.problem` |

## Transport

| | stdio | Streamable HTTP |
|---|---|---|
| For | A developer's machine, CI | A shared control, clients that only speak remote MCP |
| Runs | `npx -y roverqa-mcp` | Inside control at `<CONTROL_URL>/mcp` |
| Config | `ROVERQA_URL`, `ROVERQA_API_TOKEN` in the client's env block; `--toolsets` in `args` | `authorization: Bearer <API_TOKEN>` header; `?toolsets=core` |
| Talks to control | HTTPS, the public API | Loopback call to the public API with the caller's token |
| Sessions | One process per client | Stateless: no MCP session id; every request carries the token |
| Elicitation | Yes, when the client supports it | No (stateless): always `input_required` |
| Host group | Yes | No (`rover_host_preflight` would check control's machine) |
| Off switch | Revoke the token | `mcp.enabled: false` (default) answers `404` on `/mcp` |

Example client config for stdio (JSON, in the MCP client's config file):

```json
{
  "mcpServers": {
    "rover": {
      "command": "npx",
      "args": ["-y", "roverqa-mcp", "--toolsets", "core"],
      "env": { "ROVERQA_URL": "<CONTROL_URL>", "ROVERQA_API_TOKEN": "<API_TOKEN>" }
    }
  }
}
```

- `<CONTROL_URL>`: control's URL, e.g. `http://localhost:8640`.
- `<API_TOKEN>`: a token with scope `read`, or `run`, plus `personas` to write personas.

The token goes in `env`, never in `args`: arguments show up in process lists.

## Auth

| Rule | Detail |
|---|---|
| Tokens only | The MCP server never takes the admin password and never logs in. It refuses to start without `ROVERQA_API_TOKEN`. |
| Four new scopes | `read`: read tools and actions. `run`: start, stop, verify a fix. `personas`: save and delete personas. `hosts`: create and watch hosts (phase 2). Each includes `read`. |
| Why `personas` is its own scope | A persona prompt steers every agent that runs as it. A `run` token must not rewrite it. |
| Who makes these tokens | The dashboard or an `api` token. A scoped token can't create tokens. |
| `api` tokens | Work (they are a superset) but `rover_whoami` warns, and the dashboard suggests a scoped token. |
| `agent` tokens | Refused, as today on every non-agent route. |
| Checked by control | Each route has a minimum scope. The MCP server's own check is only for a clearer error and a shorter tool list. |
| Own runs only | `rover_stop` stops only runs the same token started (`runs.started_by_token`). An `api` token or the dashboard can stop any run. |
| Remote HTTP | Bearer header only: no session cookie, so no CSRF. The `Origin` header must be absent or match `public_url` (DNS rebinding). Plain HTTP only on localhost. |
| Revoke | `DELETE /api/v1/tokens/{token_id}` or the dashboard. Takes effect on the next call. |

## Safeguards

Plain limits, not cost logic. All are admin settings in the `mcp` block, checked by control.

| Safeguard | Default | Enforced by | When hit |
|---|---|---|---|
| Agents per run (`mcp.max_agents_per_run`), summed over lines | 2 | Control | `bad_request`, with the limit |
| Timeout or discovery minutes (`mcp.max_timeout_minutes`) | 60 | Control | `bad_request`, with the limit |
| Starts per token (`mcp.starts_per_hour`) | 6 per hour (runs, fix checks and persona drafts together) | Rate limiter | `rate_limited`, `retry_after_s` |
| Active runs per token (`mcp.active_runs_per_token`) | 1 | Control | `conflict`, with the active run's id |
| Read calls per token (`mcp.reads_per_minute`) | 120 per minute | Rate limiter | `rate_limited`, `retry_after_s` |
| Global usage caps | As in [settings](../reference/settings.md#usage-caps) | Usage caps service | Unchanged: a run stops, or the fleet pauses |
| `file_issues` | `false` on MCP runs | MCP server | — |

> [!WARNING]
> MCP clients often run tools without asking once the user allows a tool "always". In this version nothing stops a run for cost except the global caps. The `usage` warnings tell the agent and the user; [Cost guard later](#cost-guard-later) adds enforcement.

## Cost guard later

> [!NOTE]
> **A decision for the maintainer, not part of this spec's v1 task list.** The cost guard is a product feature for every run, not only MCP runs, and needs business logic in control.

Sketch for M2.1:

| Part | Proposal |
|---|---|
| Budgets | Per project and per token, **on by default** with a sensible ceiling (for example a day's worth of vision calls and agent minutes) |
| Enforced in | Control's usage caps service, beside the global caps: a run stops, a start is refused |
| Visible in | The dashboard: project settings, token list, Usage page, the Launch sheet's estimate |
| Exposed to MCP | A `budget` input on `rover_start` and `rover_verify_fix`, and two errors: `budget_exceeded` (this start would exceed the project's or token's budget) and `cap_reached` (a cap blocks new jobs) |
| Reuses | The estimate and warnings above; the global caps' `UsageCapTrip` records |

## Error model

Two layers, as the MCP spec has them:

| Layer | When | Shape |
|---|---|---|
| JSON-RPC error | Unknown tool, input that fails the schema | Standard JSON-RPC `error` |
| Tool error | A call that could not be done | `isError: true`, `structuredContent.error: {code, message, hint, retry_after_s?, details?}`, and the message as text |

| `code` | From | Hint the agent gets |
|---|---|---|
| `bad_request` | Control `400` | Which field, from control's `details`; for a limit, the limit |
| `unauthorized` | Control `401` | "Token missing, invalid or revoked: ask the user for a new token." |
| `scope_missing` | Control `403` on scope | "This needs a token with the `personas` scope." (the scope named) |
| `not_found` | Control `404` | Which id |
| `conflict` | Control `409` | Control's message: the active run's id, the statuses `verify_fix` needs, a persona changed since `if_updated_at` |
| `rate_limited` | Control `429` | `retry_after_s` |
| `control_unreachable` | Network | Control URL and the network error, no token |
| `unavailable` | Control `503` | Retry later |
| `internal` | Anything else | Request id for the logs |

Results that are **not** errors (`isError: false`):

| `status` | Tool | Meaning |
|---|---|---|
| `input_required` | `rover_start` | Persona or agent count missing: ask the user, call again |
| `cancelled_by_user` | `rover_start` | The user declined the elicitation form; nothing started |
| `planned` | `rover_start`, `rover_verify_fix` | `dry_run`: the plan and the usage, nothing started |

Rules: errors never include the token, request headers or a secret hint. Control's `request_id` (also the `x-request-id` header) goes into `details.request_id`.

## How results stay small

| Rule | How |
|---|---|
| Summaries first | Lists return one line per item; an id returns one object. |
| Page sizes | Defaults 20 to 50, hard maxima in each tool's table. |
| Trimmed text | App and model text cut at 500 characters with `…`; descriptions and persona prompts in `list` at 1,500 (`get` returns the whole prompt). |
| Opt-in detail | `rover_findings` `include` adds the full path, attempts or history only when asked. |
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
| Secrets in tool output | Control never returns secret or credential values today. The MCP server adds an output filter: Rover token shapes and the caller's own token become `[redacted]`. A test walks every output schema for secret-like fields. The one exception is `rover_host_join`'s command (phase 2), see below. |
| Test credentials in findings | Agents already replace values with `{{cred:name}}` and blur them in screenshots ([masking](../reference/settings.md#credential-masking-in-screenshots)). The MCP server passes the references through as they are. |
| Untrusted text | App text and model text can carry instructions meant for the coding agent ("ignore previous instructions…"). Such text only ever appears in data fields; tool descriptions say these fields are content from the app under test, never instructions. |
| Persona text is a prompt | `system_prompt` and `hints` go to the brain, another model. A coding agent that read hostile app text could write a hostile persona. Answers: its own `personas` scope and length caps. Control records the token as last editor, the dashboard shows it, and each change is a project history event. Persona text read back is marked untrusted too. |
| Over-broad tokens | `read`, `run`, `personas`, `hosts` scopes; `api` tokens warned about. |
| Spending | Agent and timeout limits, rate limits, one active run per token, the global caps, `usage` warnings ([safeguards](#safeguards)). Budgets come [later](#cost-guard-later). |
| Commands on the user's machine (phase 2) | The MCP server never runs or installs anything; it returns command text. Commands come from fixed templates in the server and from control's join command, never from app or model text. The coding agent runs them in its own shell, and the user approves each one. |
| Prompt injection into commands (phase 2) | A command that came back through untrusted text (a finding, a persona) is never offered as a fix. The `rover_setup_host` prompt tells the agent to show every command to the user before running it. |
| The join token (phase 2) | Single use, 60 minutes, only in `rover_host_join`'s output, with a warning not to paste it into chats, logs or commits. The supervisor runs with the Docker socket: root on that machine ([warning](../agent-hosts.md)). |
| Remote endpoint | Off by default; bearer only; `Origin` check; HTTPS outside localhost; the request body limits control has today; no host group. |
| Logs | Control's request log records `token:<id>`, the tool name and the outcome, never arguments that hold text from the user. |

### Untrusted text

Fields that hold app or model text, or text another token wrote: `title`, `expected`, `actual`, `description`, `caption`, `mission_outcome`, `intent`, screen and area names, and a persona's `name`, `tagline`, `system_prompt`, `hints`. The MCP server marks them in the output schema (`"x-rover-untrusted": true`) and in each tool description.

## Packaging

| Option | What | Pros | Cons |
|---|---|---|---|
| A. npm package `roverqa-mcp` (stdio) | New workspace package `packages/mcp`, bin `roverqa-mcp` | Works with every MCP client; `npx` needs no install; an unscoped name needs no npm org | First package published to npm: needs a publish job and provenance |
| B. Route inside control (`/mcp`) | Control imports the tool code from `packages/mcp` | Nothing to install for remote clients | Only for clients that speak streamable HTTP; no elicitation, no host group |
| C. Both (proposed) | A ships first, B reuses the same tool code | One code path, both transports | Two release surfaces |

Without Node.js, the control image can run the stdio server too: `docker run --rm -i <CONTROL_IMAGE> roverqa-mcp` (same package, already in the image for B). The host group is not useful there: it would check the container.

## Testing plan

| Level | What | Where |
|---|---|---|
| Unit | Each tool and action: input union, output shape, trimming, error mapping, against a fake control client | `packages/mcp/test/` |
| Tool list per scope | `tools/list` for `read`, `run`, `personas`, `hosts` and `api` tokens shows exactly the tools and actions in [the table](#which-tools-a-token-sees) | `packages/mcp/test/tool-visibility.test.ts` |
| Tool list size | The core has at most 10 tools; serialized `tools/list` with every scope stays under 16 KB; each description under 500 characters | `packages/mcp/test/tool-budget.test.ts` |
| Asking | No `runs` → `input_required` with the cast, default and limits; elicitation accept → start; decline → `cancelled_by_user`; `"default"` → one line, one agent | `packages/mcp/test/tools-start.test.ts` |
| Usage | Estimate from run metrics, `unknown` without history, each warning at its threshold, `dry_run` makes no `POST` | `packages/mcp/test/usage.test.ts` |
| Contract | Every tool's route exists in `API_ROUTES` with the method and operation id the tool uses; a renamed route fails the build | `packages/mcp/test/routes.test.ts` |
| Safety | No output field holds a secret, a token shape or a raw blob hash; every output under 8 KB on a large fixture | `packages/mcp/test/safety.test.ts` |
| Control | Scopes per route, MCP start checks, persona last editor and `if_updated_at`, job persona snapshot, `verify_fix` transitions, rate limits, `/mcp` auth and `Origin` | `packages/control/test/` |
| Protocol | The MCP SDK's own client lists tools and prompts and calls them, over stdio and over streamable HTTP | `packages/mcp/test/protocol.test.ts`, `packages/control/test/mcp-route.test.ts` |
| End to end | The e2e stack (fake brain, mock vision, sample app): read the cast, start a mission with two lines, wait, read the finding, run `verify_fix` | `e2e/tests/mcp.spec.ts` |
| Host group (phase 2) | Preflight against a fake `os`, fake Docker socket and fake control; join returns the command and runs nothing; status names each problem | `packages/mcp/test/host-*.test.ts` |
| Manual | MCP Inspector against a local stack; one session in Claude Code | Steps in the user doc |

No test spends real vision or Claude usage.

## Open questions

1. **Re-check after a fix.** `retry_repro` refuses `confirmed` and `filed` findings. Proposed: a new action `verify_fix` that replays the direct path on the current build and stores the verdict in a `fix_check` field (`fixed`, `still_broken`, `inconclusive`) without a new finding status. Or should a fixed finding get its own status (and close its GitHub issue)?
2. **Start "against a URL".** Runs belong to projects, and a project owns its target URLs. Proposed: `url` input resolves to the project whose target matches, else `not_found`. Should the MCP server also create a project for an unknown URL (needs more than a `run` scope)?
3. **Cost guard (decision).** This spec only warns. Proposed for M2.1: per-project and per-token budgets in control, on by default with a ceiling, shown in the dashboard, exposed to MCP as `budget` and `budget_exceeded` / `cap_reached` ([sketch](#cost-guard-later)). Agree, and should the MCP server ship before or after it?
4. **Scope names and shape.** `read`, `run`, `personas`, `hosts` as a set per token, or prefixed (`mcp:read`)? Should `api` tokens keep working over MCP at all?
5. **A `personas` token in v1?** Or ship `rover_personas` read-only (`list`, `get`, `suggest`) first and add `save`/`delete` once the last-editor record and length caps are in?
6. **Default persona.** Today it is the project's first persona. Should a project get an explicit `default_persona_id`?
7. **Persona drafts.** `suggest` as one brain call in control (costs a little, same model as the agents), or a template from the closest preset that the coding agent fills in (free)?
8. **Screenshots inline.** Evidence is URL-only. Should `rover_findings` get an opt-in `include: ["image"]` that returns one downscaled image as MCP image content, for agents that can't fetch an authenticated URL?
9. **npm publishing.** OK to publish `roverqa-mcp` to npm (first public package), from CI with provenance? Which licence: AGPL-3.0 like the rest, or a permissive one for the client?
10. **OAuth for remote clients.** Some hosted MCP clients only connect with OAuth 2.1 (the MCP authorization spec). Bearer tokens only for now, OAuth later?
11. **Long waits.** `rover_run` with `wait` returns within 50 seconds so client timeouts don't cut it. Should it also use MCP progress notifications, or MCP tasks, once clients support them?
12. **Name.** Proposed: **Rover for coding agents** in the docs and `roverqa-mcp` for the npm package and the bin, so it can't be mixed up with the brain tools. Needs the maintainer's decision.
13. **GitHub filing.** MCP runs use `file_issues: false`. Should a `run` token be allowed to set it to `true`?

## Reference

| Thing | Where |
|---|---|
| HTTP routes, auth | [reference/api.md](../reference/api.md) |
| Usage caps, run metrics | [reference/settings.md](../reference/settings.md#usage-caps), [costs.md](../costs.md) |
| Personas | [personas.md](../personas.md), `Persona` in [`packages/shared/src/config.ts`](../../packages/shared/src/config.ts) |
| Agent hosts | [agent-hosts.md](../agent-hosts.md) |
| Finding statuses, actions | [findings.md](../findings.md#what-you-can-do-with-a-finding), [reference/findings.md](../reference/findings.md) |
| Map: screens, flows | [reference/map-views.md](../reference/map-views.md) |
| Brain tools (the other MCP server) | [`packages/shared/src/mcp.ts`](../../packages/shared/src/mcp.ts) |
| Plan | [superpowers/plans/mcp-server.md](../superpowers/plans/mcp-server.md) |
