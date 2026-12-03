# Glossary

One term per concept, used the same way in every doc, the dashboard and the code. When a doc needs a word for one of these, it uses the term in the first column.

## Parts of Rover

| Term | Meaning | Not called |
|---|---|---|
| **Control** | The server: API, dashboard, SQLite, map, findings, steering. One per install (`@roverqa/control`). | server, backend, orchestrator |
| **Dashboard** | The web UI served by control. | frontend, console |
| **Agent** | One tester process: a browser, the Midscene executor and a brain. Runs one job at a time (`@roverqa/agent`). | worker, bot |
| **Agent host** | A machine that starts agent containers for control. Runs the supervisor. | node, runner |
| **Supervisor** | The `roverqa-host` process on an agent host (`@roverqa/host`). Never sees secrets. | host agent |
| **Brain** | Claude Code (`claude` CLI) driving one agent through MCP tools. Sees text only. The Rover agent image does not include the CLI: you add it ([quickstart](../quickstart.md#add-the-claude-cli-to-the-agent-image)). | LLM, planner |
| **Vision model** | The model that reads screenshots: describes screens, locates elements, checks symptoms. | VLM (in user docs) |
| **Vision endpoint** | An OpenAI-compatible URL + model + key ref that serves the vision model (`vep_…`). | vision server, provider |
| **Engine** | An optional, separate service control calls to raise leads from the records of a run and to plan and judge replays. Off by default ([engine-contract.md](engine-contract.md)). | |
| **Embedder** | The small text model in control that turns screen descriptions into vectors (e5). | |

## Projects and runs

| Term | Meaning |
|---|---|
| **Project** | One target app and everything about it: personas, credentials, map, findings (`prj_…`). |
| **Target app** | The app under test. User docs say "your app"; the sample is **TaskBoard**. |
| **App instance** | One copy of the target app with its own URL, reset and data. Control gives it to one job at a time ([app-instances.md](app-instances.md)). |
| **Fresh start** | The reset of the job's app before every discovery or mission session. A failed reset stops the session. |
| **Persona** | Who an agent pretends to be: name, a short prompt, habits (hints), viewport, locale (`per_…`). |
| **Test credential** | A login or value for a test account, referenced as `{{cred:name}}`. Typed by the agent, never shown to the brain. |
| **Known limit** | By-design behaviour, in plain words. Matching suspects are not reported. |
| **Run** | One fleet start (**Launch**): a set of jobs with personas and modes (`run_…`). |
| **Fleet** | The rows of a run: persona × mode × count. |
| **Mission** | A mode with a plain-text goal and a timeout (default 30 min). |
| **Discovery** | A mode that explores freely until a duration, a cron window or a manual stop. |
| **Job** | One unit of work for one agent: `mission`, `discovery` or `repro` (`job_…`). |
| **Agent session** | One agent working one job, from start to end, with its start state. |
| **Rejection** | An agent refuses a job it was offered. The job waits for another agent and fails once 3 agents rejected it (a repro analysis job at the first). |
| **Executor loss** | The agent running a job disappears without refusing it (host offline, container gone, agent restarted). The job is requeued and fails after 3 losses. Not a rejection. |
| **Step** | One brain tool call (`look`, `act`, `route_to`, `scroll`, `verify`) and its result. |
| **Sub-step** | One atomic action Midscene performed inside a step (locate, click, type). |
| **Act** | A step that changes the app: one interaction and its immediate follow-up. |

## Map

| Term | Meaning |
|---|---|
| **Observation** | One screenshot's structured description, with canonical text and embedding (`obs_…`). Raw. |
| **Screen** | A node of the map: observations that show the same screen. Derived. |
| **Transition** | An edge: an act that leads from one screen to another. |
| **Flow** | A named sequence of transitions that reaches a goal. |
| **Map** | Screens, transitions and flows of one project, shared by all agents. |
| **Area** | The app section a screen belongs to (e.g. "Tasks"), from the description. |
| **Identity key** | Area + screen kind + overlay: the exact-match pre-filter when matching screens. |
| **Layout key** | Identity key plus the page's structure (nav, regions, control labels), without title or content. Same layout key = same screen with other data (a filter or query variant). |
| **Layout signature** | A coarse edge grid of a screenshot, computed by control. Same area and a close signature = the same page with other data (identity v3). |
| **Grey zone** | A match score between `grey_zone_floor` and the match threshold: the vision model picks among candidates. |
| **Recompute** | Rebuilding the derived map from observations and corrections. |

## Steering

| Term | Meaning |
|---|---|
| **Shortlist** | About 5 scored targets control offers the brain, each with a reason. |
| **Pick** | What the brain chose: `shortlist`, `random`, `override` or `free`. |
| **Claim** | A soft lease on a picked target, so parallel agents spread out. Other agents are never offered that target, and its area ranks lower for them. Leases expire unless renewed. |
| **Diversity brake** | Leaves an area out of the shortlist once it holds too much of an agent's steps. |
| **Route** | Replaying a known path from memory to reach a screen. |

## Findings

| Term | Meaning |
|---|---|
| **Suspect** | Something an agent reported as possibly broken. Not yet a finding anyone should read. |
| **Symptom check** | The yes/no question about a suspect's symptom, written at report time and asked by the gate and every verification attempt. Kind `static` (one frame) or `change` (before vs after the trigger). |
| **Sighting** | One report of a bug. Sightings of the same bug form a cluster that is verified once; the others count as occurrences. |
| **Gate** | The agent's check before a suspect is stored: did the last click land, is the symptom visible. |
| **Repro** | Verifying a suspect on a fresh app: the layers (shortest path first), then the full recorded path, 3 attempts each by default. [findings.md](findings.md#repro) |
| **Inconclusive** | A repro round that says nothing about the bug: no attempt reached the trigger (lost job, broken path, wrong screen, stuck at sign-in), or a timed replay ran on a busy host. Retried. |
| **Repro layer** | What a bug needs, the path that verified the bug: `direct`, `recorded` (cause), `inferred` (cause) or `unexplained` (only the full recorded path). [findings.md](findings.md#layers) |
| **Input** | One device action and how the screen reacted to it, with its timing (`inp_…`). An act is one or more inputs. [engine-contract.md](engine-contract.md#parts-of-an-act) |
| **Act effect** | What an act did, as the engine read it from the act's inputs: a summary, the before and after frames with the clicked, removed, changed and new regions outlined, the timings and the elements involved. The **Live feed** and the session player show it on each step row and in **What changed** for the selected step, when the engine offers it. [engine-contract.md](engine-contract.md#view-routes) |
| **Element** | A control the engine tells apart on a screen (a button, an icon, a row), with where each part of its identity comes from, its uses and what using it usually does. The **Map**'s **Elements** tab shows it, when the engine serves it. [map-views.md](map-views.md#screen-panel) |
| **Revisit** | A later visit to a screen compared with the visit before it: what is new, vanished or changed, each next to the earlier act that explains it. A change nothing explains is listed for review only. The **Map**'s **Revisits** tab shows it. [map-views.md](map-views.md#screen-panel) |
| **Lead** | Something that looks wrong and is not checked yet, raised by a checker from a rule, the app's own history or an agent's claim. Its id is the checker's own. A lead whose gate is held is a **warning**: it is checked only when a person asks. [engine-contract.md](engine-contract.md#lead) |
| **Verification plan / verdict** | How a checker checks one lead on a fresh app / the result, with the attempts it rests on. [engine-contract.md](engine-contract.md#verification-plan) |
| **Short path / full path** | The shortest path that confirmed the bug (at least 2 of 3 replays by default) / everything the agent did up to the trigger. |
| **Direct path** | The short path of the winning layer, shown first in every view. None while not computed, and none for **cause not found**. |
| **Status line** | One line saying where a finding is: in the pipeline (`Queued · position 4`, `Repro · layer 1 · attempt 2/3 · running on agent-1`), else its status and direct path. [findings.md](../findings.md#the-status-line) |
| **Queue** | Findings waiting for an agent, in the order agents take them. Reorder with **↑** / **↓** / **Run next**. [findings.md](../findings.md#reorder-the-queue) |
| **Watch live** | Opens the **Live feed** on the agent running a job, with the finding's stage, layer, hypothesis and attempt above the screenshots. [findings.md](../findings.md#watch-a-repro-live) |
| **Watch replay** | Opens a session that is over in the session player on **Runs**. **Watch live** becomes **Watch replay** once the job's session ends or its agent is no longer connected. [findings.md](../findings.md#watch-a-repro-live) |
| **Hypothesis log** | Every candidate path the repro cause analysis tried, with its replay result. |
| **Finding** | A suspect and its whole history: gate, repro, dedupe, issue (`fnd_…`). Statuses: [findings.md](findings.md#state-machine). |
| **Duplicate** | A finding with the same trigger screen, the same kind of trigger step and the same symptom as an earlier one ([dedupe rules](findings.md#dedupe-and-known-limits)). |
| **Evidence branch** | An orphan branch in your repo (`rover-evidence`) holding the issue's screenshots. |
| **`rover:intended`** | The GitHub label that turns a finding into a known limit. |

## Access

| Term | Meaning |
|---|---|
| **Secret** | An API key or token in control's encrypted store, referenced as `secret:NAME`. Set in **Settings → Secrets**. |
| **Admin password** | Logs in to the dashboard. Set at first start in the dashboard (opened on localhost or `ROVERQA_PUBLIC_URL`), by `ROVERQA_ADMIN_PASSWORD` at every start, or in **Settings → Account**. |
| **API token** | A bearer token for scripts (`<API_TOKEN>`), see [Get an API token](../settings.md#get-an-api-token). |
| **Agent token** | What an agent uses to connect to control. Compose writes it to a shared volume. |
| **Join token** | A one-time, 60-minute token that enrolls an agent host. |
| **Claude token** | The `claude setup-token` value, stored as the secret `CLAUDE_CODE_OAUTH_TOKEN`. |

## Placeholders in docs

| Placeholder | Means |
|---|---|
| `<CONTROL_URL>` | Control's URL, e.g. `http://localhost:8640` |
| `<API_TOKEN>` | An API token |
| `<PROJECT_ID>` | A project id, `prj_…` |
| `<UPPER_CASE>` | Any value you fill in; each doc explains it below the block |
