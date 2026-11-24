# Rover QA: M1 specification

Status: M1 specification, draft v1 (2026-11-24). Nothing is built yet.
Licence: Apache-2.0. CLI: `roverqa`.

## 1. What Rover QA is
Rover QA is a generic, open-source, self-hosted AI tester. It uses an app the way an end user does, purely by looking at the screen. It remembers where it has been and reports bugs as GitHub issues with evidence, for developers or fixing agents to pick up. It runs continuously, in fleets of configurable personas, and is controlled from a web dashboard.

## 1a. Design goals
- **About 80% of the quality of the best conventional crawlers, fully automated, with no ongoing labour.** It's built for small teams and solo developers.
- **Cost:** runs on the Claude subscription, on local models, or for under ~$10/month extra. Local vision comes first, and cloud vision is optional.
- **Automatic bug discovery.** Measurable regression is out of scope; the target project's own scripted tests (e.g. Playwright) cover it.

## 2. Principles (binding)
1. **Vision-only.** It perceives and acts only through the screen, so it works for any tech (web, desktop, any framework). Slower and less precise than DOM tools; that is accepted.
2. **Report, never fix.** No code changes, no code analysis, no technical debugging, no regression tests. Issues are the hand-off.
3. **Memory is the product.** The map of screens, routes and flows is the core output. The user views and corrects it.
4. **Always isolate.** One fresh app instance per agent, started from a deterministic state (fresh app, mock data).
5. **Determinism is the expectation.** The same signals from the same start must give the same outcome. A deviation is a signal, never noise.
6. **Evidence is never lost.** Every stop path flushes steps and evidence first.

## 3. Out of scope for M1
- UX judgment. Later, maybe as measurable friction (task success, steps, dead ends) under its own label.
- Regression tests, technical analysis, fixes.
- An OpenAI-compatible brain loop (Claude is the only brain in M1).
- Live view (VNC) and sandboxing.
- macOS targets (later milestone).
- Mobile targets (Android/iOS). Midscene supports them, but they weren't discussed.
- Remote-screen (RDP) agents. Windows uses a native install instead.
- **No DOM/console/network/log probes, by deliberate choice.** Rover sees only what a user sees and stays clean and agnostic. Technical analysis belongs to whoever picks up the issue.

## 4. Architecture

### 4.1 Components
| Piece | Runs | Job |
|---|---|---|
| **Control** | One container | API, dashboard, memory (SQLite), job queue, evidence store, credentials library, usage metrics |
| **Supervisor** | Each test machine/container, starts with the OS or container | Connects to control, lifecycle (start/stop/wipe/reset/update), restarts the agent |
| **Agent** | In the screen session (inside the container, or in the logged-in desktop session on Windows) | Brain + hands: Claude Code + Rover's MCP server + Midscene |

One binary with modes: `roverqa supervise | run | mcp | doctor`. One build per OS.

### 4.2 What runs where
```
┌─ test machine (container or Windows VM) ─────────────────────────┐
│ app under test                                                   │
│ Claude Code (brain) ──MCP──► roverqa mcp ─┬─ Midscene (library) ─┼─► screen
│                                           └─ step/evidence logger│
└──────────────────────────────────────────────────────────────────┘
     │ Anthropic (Claude sub)   │ vision model (OpenAI-compatible)   │ control (HTTPS)
```
Clicks and screenshots stay local. Only three things leave the machine: Claude's reasoning, vision-model calls, and calls to control.

### 4.3 Networking
- Agents **dial out** to control over HTTPS with an **agent token** generated in setup. Control never needs to reach agents.
- The agent holds one persistent two-way connection (WebSocket, falling back to long-poll). Control pushes commands (stop, pause, wipe, new job) down that connection; the agent pushes steps, evidence and findings up it.
- If control is unreachable, the agent buffers locally and uploads later.
- Reaching control (Tailscale, LAN, reverse proxy, SSH tunnel) is the hoster's responsibility. Setup asks for the control URL. An SSH tunnel is documented as an option, not built in.
- **One versioned API** serves the dashboard, the MCP tools, the CLI and external callers (CI, other agents).

## 5. Models

### 5.1 Brain: Claude Code on the user's Claude subscription
- Uses the official `claude` CLI, headless, authenticated with the user's `claude setup-token` token (`CLAUDE_CODE_OAUTH_TOKEN`). **This is a manual setup step**, and Rover never automates the login.
- The README says plainly that this mode uses the user's own login, and that each user is responsible for staying within Anthropic's terms.
- Claude Code's own memory is disabled for agents. Each session starts stateless, and Rover's memory is the only long-term memory.
- Claude's role: choose the next goal, judge "is this a bug?", read and write memory through tools. Also used for code discovery and for grey-zone judgments in the findings flow.
- **Claude never sees screenshots.** It works on text descriptions only.
- Context: configurable cutoff, default sized for a 200k window, with the hand-over to a fresh session starting at ~160-180k. Setup explains model choice and recommends a cutoff per model.
- M1 runs one session with that cutoff; the fresh session is briefed from memory. The builder measures cost per step and repeat rate over a session's life.

### 5.2 Eyes and hands: Midscene + an OpenAI-compatible vision model
- Midscene is used as a **library** inside `roverqa mcp`, not through its Skills/CLI, so screenshots never enter Claude's context.
- One OpenAI-compatible connector: base URL, key, model name and **model family** (a dropdown; Midscene needs it for coordinate handling). It works with a local server (Ollama, vLLM, LM Studio) or the cloud (Gemini, Qwen, OpenRouter, ...).
- Midscene roles: **locate** (find the element), **insight** (describe the screen and run the visual check). These can use different models.
- Suggested local models: UI-TARS 1.5 7B or Qwen-VL 4-8B on a GPU. CPU is too slow.
- One shared model server per fleet, not one per agent.
- If the GPU is busy with something else, agents pause, or fall back to a cloud endpoint if one is configured.

## 6. Agent loop and tools

### 6.1 The split
| Who | Does |
|---|---|
| Claude | What and why: next goal, judgment, memory reads and writes |
| Rover MCP | Glue: tools, automatic logging, evidence capture, memory bookkeeping, talking to control |
| Midscene | How: performs goals on screen, describes screens |
| Control | Memory, queue, dashboard; small embedder, no LLM |

### 6.2 Tools (indicative; the builder finalises them)
- `look()`: structural description of the current screen, plus visual anomalies, as text.
- `act(instruction)`: a single action or a short multi-step goal ("sort the user list by created date"). Claude chooses the granularity; adversarial personas go fine-grained.
- `route_to(screen)`: replays the known path from memory through Midscene with no Claude call per step. Returns "arrived" or "failed at step n"; a failing known path is a finding candidate.
- `recall(area)`: known screens, flows tested, open findings, notes.
- `report_finding(...)`: creates a suspect (see §9).
- `claim(area)`: reserves an area so parallel discovery agents don't duplicate each other.

### 6.2a How memory reaches Claude
- **At session start:** a compact **briefing** injected into the prompt: known screens, where to go, shortest known paths, open findings for the area, flows already tested. It's a snapshot.
- **During the run: live tools** (`recall`, `route_to`, `claim`). Other agents change memory while a run is in progress, so agents must re-query rather than rely on the briefing.
- **Midscene's own cache** (element locators/plans) is a disposable speed-up only, local to the machine. Rover's memory is the single source of truth.

### 6.3 Automatic, never left to the model
After every `act()`, Rover MCP:
1. stores the screenshot and full signals,
2. gets a structural description,
3. runs screen identification (§7.3),
4. records the edge, and
5. streams the step (screenshot + Claude's thoughts + action) to control for the dashboard feed.

Claude reads the result as "you're on Users › List (known, visited 14×)" or "new screen".

## 7. Memory and data model

### 7.1 Storage
SQLite, owned by control and accessed only through control's API. `sqlite-vec` provides vector search; embeddings come from a small e5 model via `transformers.js` inside Node.

### 7.2 Layers
- **Raw layer: traces, immutable, the source of truth.** For each step, the trace records:
  - **start state:** app build/version, mock-data seed, fresh or not;
  - **inputs:** exact typed text, selections, keys;
  - **environment:** clock/date, viewport/window size, locale;
  - **timing:** the wait before each action;
  - the action, and the outcome.

  Credentials are stored as references only (§10).
- **Derived layer: recomputable index.** Screens (nodes), edges (screen + action-with-relevant-input → outcome), flows, visit counts, coverage. Recomputed from traces whenever the user corrects something or matching improves, so corrections are never destructive.

### 7.3 Screen identity
1. **Route prediction.** If the edge (screen, action) is known, the expected screen is known, so check that the description fits it.
   - A match ends the check (most steps, once the map is mature).
   - A mismatch means a new screen, or a **finding candidate** (the action leads somewhere unexpected).
2. **Embedding search.** The description is matched to the nearest **screen clusters**. Each screen has a canonical description plus every matched observation embedding.
   - High similarity: matched automatically.
   - Low similarity: new screen.
3. **Grey zone.** The vision model sees the screenshot plus the 3-5 candidates' canonical descriptions and picks one or "none of these" ("none" is always offered, against priming bias). Uncertain pairs go on the user's **review list**.
- Descriptions are structural, not content-based.
- The vision model is given the map's vocabulary (region and control names) so wording lines up.
- Screens are the identity. Routes are edges: deep testing happens per screen, a light arrival/state check per route. Path-dependent bugs (deep links, prefilled state, back behaviour) are caught by the route check.

### 7.4 Flows
- **Structural:** sequence of canonical screens plus action kinds.
- **Intent:** a one-line goal, embedded.
- Two flows are the same if the screens match and the intents are close.
- Approximate matching (embedding plus threshold, no LLM) is fine, because flows only feed coverage statistics.
- Flows are kept at intent level, never exact click sequences.

### 7.5 Determinism
- Each action includes its relevant input ("Save with empty name"), so an edge has exactly one outcome.
- If an edge gives a different outcome under the same recorded signals, control **diffs the two traces** and attaches the diff to a finding. Identical signals with different outcomes is itself evidence of a non-determinism bug.
- Known non-deterministic sources are pinned in setup where possible: frozen clock, fixed data seed, stub/fixed-seed LLM features. What can't be pinned is marked "expected to vary".

### 7.6 Corrections (dashboard)
Merge, split and rename screens. Corrections reassign stored observations and rewrite the derived index.

### 7.7 Seed map from code discovery (optional)
- Claude Code reads the target repo once and produces a JSON seed map: screens and routes with real names, contextual names where code has none.
- It uses the same format as the discovered map and is correctable before the first run.
- The seed is a hypothesis, never a whitelist: it misses dialogs, empty/loading/error states and conditional screens, and exploration adds them.
- Mismatches become free findings:
  - in the map but unreachable,
  - reachable but not in the map,
  - planned routes that fail.

## 8. Runs, modes and fleets
- **Persona:** an editable system prompt.
- **Fleet:** a list of (persona, mode, count). Persona and mode are independent.
- **Mission mode:** a plain-text goal ("try to break filtering on the user list").
  - Ends when the agent declares it done with a summary, on manual stop (dashboard/API/MCP), or at the timeout.
  - Timeout rule: the user gives one in the prompt; if missing, they are prompted; if they still give none, a default is offered; running without one is allowed after a warning.
- **Discovery mode:** guided by long-term memory (unvisited or least-visited screens first, untested flows, areas changed in new builds), with some randomness, plus claims across agents.
  - Ends on a timespan, a cron window, or a manual stop.
- **Runs and sessions:**
  - A run is one or more Claude sessions; a new session starts at the context cutoff, briefed from memory.
  - Discovery containers may live for the whole run.
  - Missions and repro checks start from a fresh app.
- **Stop:** finish the current step, flush steps and evidence, exit. A hard kill only comes after a grace period.
- **Run end:** a run report (screens discovered, flows covered, findings, usage, mission outcome).

## 9. Findings flow
1. **Suspect.** The agent reports; the finding is stored with evidence in control. The agent keeps exploring and never blocks.
2. **Repro check.** Control starts a repro job on a fresh instance. The repro steps are the **shortest known path** from app start to the screen, plus the triggering actions, not the agent's wandering trace.
   - Not reproduced: the finding stays "unconfirmed" in memory and is retried later.
3. **Dedupe.** Semantic comparison against open and recent issues.
   - A known bug gets a "seen again" comment on the existing issue (throttled).
4. **Confirmed.**
   - Evidence (screenshots, step replay, trace diff if any) is committed to a long-lived **evidence branch** in the target repo; branch and repo are configurable.
   - A GitHub issue is opened with repro steps and links to the evidence. **No PRs.**
- Issue layout, labels and severity, dedupe thresholds, comment throttling and the retry/drop policy for unconfirmed findings are **left to the builder**.

## 10. Credentials library
- Stored in control, encrypted at rest, and sent to an agent only for the job that needs it.
- Setup warns: **test credentials only**.
- Credentials are referenced as `{{cred:name}}`. Claude only ever sees the reference; Rover MCP substitutes the value at typing time.
- Traces store references, never values. Credential fields are masked in screenshots before storage. This matters because evidence may land in public repos.

## 11. Usage monitoring
- **Raw data in SQLite:**
  - per call: agent, job, persona, input/output/cache tokens, screenshot count, duration;
  - account-limit samples: 5-hour and 7-day percentages as reported by Claude Code. These are account-wide and include the user's other Claude use.
- **M1 charts:**
  1. account weekly and 5-hour usage, plus Rover's share;
  2. burn rate with a forecast of when the limit is reached;
  3. usage per persona;
  4. tokens per confirmed finding.
- **Caps** on the account figures (e.g. pause the fleet at 60% of the week; no new job above 80% of the 5-hour window).
- At a cap or a real rate limit: graceful pause, then resume after the window resets.

## 12. Packaging and deployment

### 12.1 Docker (Linux targets: web apps and Linux desktop apps)
- Multi-stage Dockerfile. **Stage 1 is our base** (`roverqa/agent`): Node, `claude` CLI, roverqa with Midscene, Xvfb, browser. **Stage 2 is the user's**: copy and install their app, free to design. Samples cover a static SPA, a Node app and a Linux desktop app.
- One container = app + agent + screen. Scale by running more containers.
- Our entrypoint starts the screen, launches the app via `APP_START`, waits for `APP_READY` (URL or window title), connects to control and takes jobs. We own the lifecycle.
- Large shared assets (e.g. ML models) can be mounted read-only to cut duplication.
- Images published to GHCR, version-tagged: `agent` (base) and `control`.
- `roverqa doctor` checks the image (display, browser, fonts, start command, ready check) and states fixes plainly.

### 12.2 Native install (Windows; any OS without Docker GUI support)
- Note in the docs: Windows containers have no GUI, so Windows targets use a native install on a machine or VM.
- One installer, per-OS bundle (Node + roverqa + Midscene native modules).
- The **supervisor** runs as an OS service (Windows service / systemd).
- The **agent** runs inside the logged-in desktop session, because services run in session 0 and can't see the screen. The supervisor launches it into the active session, or it autostarts at logon.
- Prerequisites, checked by `doctor`: auto-logon, no lock/sleep/screensaver, no disconnected RDP session (that blacks out the screen).
- Reset between jobs: a user-provided reset script, run from the dashboard (wipe app data / reinstall), or a VM checkpoint revert. One agent per Windows machine.

## 13. Dashboard (M1 scope)
- **Setup:**
  - control URL and agent tokens;
  - Claude token (manual step, with instructions and the ToS note);
  - vision connector (URL, key, model, family) with model guidance;
  - context cutoff;
  - GitHub repo, evidence branch;
  - credentials library;
  - target app config;
  - non-determinism pinning.
- **Code discovery:** start it, then review and correct the seed map.
- **Map:** graph view (React Flow/Cytoscape), screen details, coverage, corrections (merge/split/rename), and the review list of uncertain pairs.
- **Agents:** fleet and persona configuration; start/stop/pause/wipe; live step feed (screenshot + Claude's thoughts + action) and replay of past runs.
- **Findings:** suspect/unconfirmed/confirmed list with issue links.
- **Metrics:** agents running, jobs done, findings, screens covered, plus the four usage charts.
- **Access:** a single admin login (password set at first start), and API tokens for automation.
- **Projects:** one control can hold several target apps as projects; all data is project-scoped.

## 14. Stack
TypeScript monorepo (pnpm workspaces):
| Package | Contents |
|---|---|
| `agent` | supervisor, agent, MCP server; Midscene SDK |
| `control` | Fastify or Hono, `better-sqlite3` + `sqlite-vec`, `transformers.js` embeddings |
| `dashboard` | React + Vite, served by control |
| `shared` | API types/schemas used by all |

Control and dashboard ship as one container. Code and docs must be readable by people who don't write TypeScript.

## 16. Build order
1. **Spike (before real code), one agent on a real web app:**
   - usage burn: one agent, one hour, what share of the weekly limit;
   - does Midscene expose the sub-steps of a multi-step `act()` programmatically;
   - are a local model's screen descriptions stable enough for matching;
   - do evidence images from a private repo branch render inside issues;
   - per-step latency of the brain + vision split.
2. **Contract:** API and data model in `shared`.
3. **In parallel:** control + agent, and the dashboard against recorded sample runs.
4. Findings flow, credentials, usage caps.
5. Native Windows install.
6. Docs, samples, README (ToS note, test-credentials warning), GHCR images, first public release.

## 17. Left to the builder
Issue layout, labels, severity, dedupe and match thresholds, throttling, retry/drop policy, endpoint names and payloads, WebSocket vs long-poll, exact table schema, claim semantics, the randomness share in discovery, persona defaults, and the default mission timeout.

## 18. Deferred / later milestones
- OpenAI-compatible brain loop.
- UX judgment.
- Live VNC view and sandboxing.
- macOS.
- Remote-screen agents.
- Sharing Midscene's cache via control.
- Mobile targets.
- Richer metrics.
- A cheap "Midscene-only" fleet mode.

## 19. Decisions from review
1. ~~Measurable quality over time~~ **Decided: out of scope.** QA regression is handled by the target project's own scripted tests (e.g. Playwright). Rover is discovery and reporting only; no saved missions, per-build map diff or known-route replay as a regression feature in M1.
2. ~~Missions from what changed~~ **Decided:** stay agnostic, no git integration in M1.
   - **Changelog → missions:** when starting a run, the user can paste a free-text changelog (or CI passes it via API/CLI). Claude splits it into X missions, the dashboard shows them for review/edit, and they run as normal mission jobs across the fleet. It's mission mode × X from free text, not a third mode.
   - **Self-detected changes:** on a new build (build identity = image tag or a version passed by the user/CI), Rover compares against the map. Changed routes, screens that no longer fit their cluster, and removed or new screens are flagged "changed in build X" and prioritised in discovery. Changelog-mentioned areas are prioritised too.
3. ~~macOS~~ **Decided: out of M1**, deferred to a later milestone.

All §19 questions are resolved. The spec is complete for M1.
