# Builder decisions

Reference for contributors and coding agents. SPEC §17 leaves these details to the builder. One line per decision, with the reason. The code that encodes each one is named in brackets. Later sessions append here instead of changing the decision silently.

## Contract and tooling

| # | Decision | Reason |
|---|---|---|
| D1 | **zod 4 is the single source of truth.** TS types are `z.infer`, OpenAPI 3.1 comes from zod's built-in `z.toJSONSchema` (no extra OpenAPI library). [`shared/src/openapi.ts`] | One dependency fewer; zod 4 emits JSON Schema 2020-12, which is what OpenAPI 3.1 uses. |
| D2 | `openapi.json` is committed and a test fails when it is stale. Regenerate with `pnpm gen`. | Reviewers see API changes in the diff; nobody has to remember to regenerate. |
| D3 | Components in `openapi.json` use the **output** shape (fields with defaults are required). TS callers should use `z.input<>` for request bodies. | One schema per name keeps the document small; clients in this repo use the zod types directly. |
| D4 | Packages consume `@roverqa/shared` **from source** through the custom export condition `@roverqa/source` (tsconfig `customConditions`, Vite/Vitest `resolve.conditions`). `dist/` is used only at runtime in production. | No build step needed before typecheck/test; still a normal package for the container build. |
| D5 | TypeScript 7 (native compiler), Node 22, pnpm 12, Biome 2, Vitest 5. Markdown is not formatted by Biome. | Current, maintained versions; Biome's Markdown formatter would rewrite the spec. |
| D6 | Ids are opaque `<prefix>_<suffix>` strings (`scr_`, `stp_`, `fnd_`, ...). Control uses ULIDs for the suffix. [`common.ts: ID_PREFIX`] | Self-describing in logs and URLs; schemas catch mixed-up references. |
| D7 | **Raw records get agent-generated ids** (steps, observations, findings, usage). | Upload after a disconnect is an idempotent upsert; the brain gets a finding id immediately even when control is offline. |
| D8 | Timestamps are ISO-8601 UTC strings; durations are integer ms; tokens are integers. | JSON-native and sortable as text in SQLite. |
| D9 | Images and other blobs are **content-addressed by SHA-256**. `ImageRef` carries hash, mime and size, and for crops the parent hash plus rect. | Deduplicates identical screenshots for free; stable links; the identical-screenshot skip needs hashes anyway. |

## Protocol (agent ↔ control)

| # | Decision | Reason |
|---|---|---|
| P1 | **WebSocket only** in M1, at `/api/v1/agent/ws`; no long-poll fallback yet. | Simpler; the agent dials out, so proxies are the hoster's concern (SPEC §4.3). Long-poll can reuse the same message union later. |
| P2 | Auth: `Authorization: Bearer <agent token>` on the upgrade, then a `hello` frame within 10 s; `welcome` or `reject` + close code 4001-4006. | Token check before any state is created; explicit version negotiation. |
| P3 | Protocol version is an integer in every frame (`v`). Breaking changes bump it; control lists supported versions in `reject`. | Agents on old images fail loudly instead of misparsing. |
| P4 | **Durable messages** (steps, observations, findings, usage, session/job events; and control's job/stop/command frames) carry a per-direction `seq`, are acked cumulatively and resent after reconnect from `hello.resume.last_control_seq` / `welcome.last_agent_seq`. | Evidence is never lost (principle 6); a cumulative ack is simple and cheap. |
| P5 | Binary blobs go over HTTPS `PUT /api/v1/agent/blobs/{sha256}`, never over the socket. `blob.missing` RPC avoids re-uploads. | Keeps the socket responsive; uploads are resumable and idempotent. |
| P6 | Live memory queries (identify, recall, route, claims) are **RPCs over the socket**, not durable. Offline → the MCP tool degrades (identification deferred, control matches on upload). | Those answers are only useful now; replaying them later makes no sense. |
| P7 | Heartbeat every 15 s from the agent; offline after 3 missed. | Matches typical proxy idle timeouts; ~45 s to detect a dead agent is fine for M1. |
| P8 | Credentials travel only inside the `job.assign` that needs them, are held in memory and never logged. | SPEC §10. |

## Map and matching

| # | Decision | Reason |
|---|---|---|
| M1 | Screen description = structured JSON (spike S0 fields) + `scrollable` / `more_content` (SPEC §20); `screen_kind` is a closed list. | The spike showed structured output at temperature 0 is the stable variant. |
| M2 | Identity key = normalised (area, kind, overlay). Matching order: route prediction → exact key → same layout (layout key, then screenshot layout signature) → e5 cosine on the canonical text against each screen's **canonical observations** → grey zone. Never single-link. Details: [screen-identity.md](screen-identity.md). | Spike S0 §4 recommendation; layout signal from identity v3 (C5b). |
| M3 | Default embedder `Xenova/multilingual-e5-small` (384 dims), match threshold **0.985**, grey zone 0.97-0.985, 4 candidates; layout signature match 0.7, doubt floor 0.5, cross-area penalty 0.005. | Calibrated in the spike, re-checked with the identity v3 harness: e5-base, e5-large and bge-m3 were not better with the layout signal on. |
| M4 | Observations are raw; the screen assignment (`screen_members`), screens, transitions, flows and uncertain pairs are derived and carry a `derivation_id`. `map_version` increments on every derivation. | Recompute from raw at any time (SPEC §7.2); dashboard knows when to refetch. |
| M5 | **Corrections are anchored on observation ids**, not screen ids. | Screen ids are derived and may change on recompute; observation ids never do. |
| M6 | Scrolling never creates a screen: observations store the scroll position and screens keep `regions_seen` in tenths of the scroll extent. | SPEC §20 (content outside the viewport). |
| M7 | Steps keep `screen_at_capture` (what the brain was told then) separately from the current derived assignment. | The raw log must stay true to what happened even after the map changes. |
| M8 | Vectors live in sqlite-vec `vec0` tables partitioned by project, cosine distance, with the owning table's INTEGER rowid. A different embedder (dims) means a new migration and table. | Keeps vector search per project; avoids silent dimension mismatches. |
| M9 | Flows match when the screen sequence is equal and the intent embedding is ≥ 0.95 cosine. | SPEC §7.4: approximate is fine, flows only feed coverage. |
| M10 | **Control derives identity keys** from the raw description (`IDENTITY_VERSION`); the agent's key is a hint. Keys drop theme words, ids, quoted titles, text after `:`/` - `, and never use the app's name as the area. Older rows are re-keyed on start, then the map is rebuilt. [`control/src/memory/identity.ts`] | Spec §22: R1's map split screens by theme, scroll and content values. |
| M11 | A **scrolled observation's route prediction** is the session's previous observation, derived on every replay (not stored). Route predictions are accepted when area and overlay match (the kind may waver). [`map/engine.ts withScrollPrediction`] | Scrolling never creates a screen (M6); old data gets the fix on rebuild. |

## Findings

| # | Decision | Reason |
|---|---|---|
| F1 | Lifecycle: `suspect → repro_queued → repro_running → reproduced → confirmed → filed`; side exits `unconfirmed`, `dropped`, `rejected`, `duplicate`, `known_limit`. Only `reproduced → confirmed` passes the vision check. [`FINDING_TRANSITIONS`] | SPEC §9 + §20 (vision check before dedupe). |
| F2 | The brain must give a yes/no `symptom_check` question with every suspect; the repro job asks it of the vision model on one (cropped) image. | The spike's false positives came from text-only judgement; the brain knows best what to check. |
| F3 | Repro attempts: 2 per round (now 3, see F10); unconfirmed findings are retried after 24 h; dropped after 4 unconfirmed rounds. | Cheap to retry, bounded cost. |
| F4 | Dedupe: exact `dedupe_key` (identity key + normalised symptom, sha256/16) first, then embedding cosine ≥ 0.92 against open issues and issues closed in the last 30 days. | Exact key catches the common case without a model; embedding handles rewording. |
| F5 | "Seen again" comments: at most one per issue per 24 h. | Avoids issue spam from fleets. |
| F6 | Severity S1-S4 (S1 data loss/crash/security/core flow impossible, S2 feature broken, S3 wrong but usable, S4 cosmetic), set by the brain and editable later; older P0-P3 data maps to S1-S4. Issue label `rover` by default (was `rover-qa`). | The approved issue format (docs/issue-format.md) uses S1-S4. |
| F7 | Evidence links in issues use `raw/<commit-sha>/<path>` on the evidence branch (default `rover-evidence`). | Spike S0 §6: pinned to a commit, renders for repo members. |
| F8 | Suspects matching a project's `known_limits` go to `known_limit` and are never filed. | Spike S0 found by-design dead ends in the target. |
| F9 | **Suspect gate** (W2): a report is a `suspect` only with a `yes` symptom check, and never right after a failed act (`verified: false`, even after a retry). `verified: null` (Escape, hover, scroll: "nothing changed" may be the symptom) is left to the symptom check; otherwise `rejected_at_gate` with the reason. Control decides from the facts the agent sends. [`control/src/findings/gate.ts`] | R1: all 3 suspects were missed clicks that Midscene called "ok". |
| F10 | Repro replays the **recorded steps** (exact actions, typed text) from the session start, not the shortest path; sessions over 25 steps keep the last 25 behind the shortest known route. Replay is checked per step by perceptual hash; a break redoes the attempt with AI-located steps from there, then one brain-guided attempt. Supersedes F3's attempt count: 3 attempts, ≥ 2 → `reproduced`, 1 → `flaky`, 0 → `not_reproduced`. [`control/src/findings/repro-plan.ts`, `agent/src/repro/`] | The brief: deterministic first, the brain only when replay breaks. |
| F11 | Dedupe rules: (1) same screen (id or identity key) + symptom equal by key or cosine ≥ 0.9; (2) embedding of screen + symptom + intent ≥ `dedupe_threshold`. Suspects are deduped against confirmed/filed findings before a repro job (saves repro runs); reproduced ones against reproduced/confirmed/filed. Duplicates point at the root and raise `occurrences`. [`control/src/findings/dedupe.ts`] | Fleets report the same bug many times. |
| F12 | Known limits match by words (≥ 70 % of the limit's content words in the suspect) or embedding cosine ≥ `known_limit_threshold`. | Short by-design sentences; words catch most, the embedding catches rewording. |
| F13 | Evidence is committed through the git data API (blobs → tree → commit → ref); a missing evidence branch is created as an orphan branch with only Rover's files. Issue text and labels follow [docs/issue-format.md](../issue-format.md): project labels (default `rover`) + `severity:Sx` + `area:<area>` + `rover:flaky` when 1 of 3 attempts reproduced. Filing failures leave the finding `confirmed`. [`control/src/github/`] | No clone needed; the target's code history stays untouched. |
| F14 | `secret:NAME` token refs resolve through the secret store's `resolveRef` when present, else `ROVERQA_SECRET_<NAME>` from the env. [`control/src/github/token.ts`] | The write-only secret store lands in a parallel W2 session. |
| F15 | Issue sync: filed findings' issues are read every 10 min (with the retry sweep) and on **Findings** page load (`POST …/findings/sync-issues`). `rover:intended` → `known_limit` + the title appended to `known_limits` (case-insensitive, once); closed without it → `finished`. Per-finding GitHub errors are returned, not thrown. [`control/src/findings/flow.ts`] | Humans decide what's intended; Rover only filters its own mistakes (§23). Dashboard-only notifications, no webhooks needed. |
| F16 | Before/after and trimmed paths: after a "yes", the symptom question is asked again on the same crop of the screen before the trigger; "yes" there too → `unclear` (already visible, not caused by the trigger). With a second click (#70) the gate checks the screen after the first try, then the current screen; each compares with the before screen only when it differs from it (the first try changed nothing by definition, so it is never compared). Filed issues show the repro path trimmed to state-changing steps (inputs, keys, drags, steps that changed the screen, and the trigger); `replay.json` keeps the full path. Drag and drop records start and end points and replays as mouse down → move → up. [`agent/src/repro/gate.ts`, `control/src/findings/repro-plan.ts`, `agent/src/repro/replay.ts`] | Fewer false positives from pre-existing states; shorter issues; drags replay without the brain. |
| F17 | **Repro cause analysis** after confirmation: classify the bug, not the steps. Layers cheapest first: direct (map route + trigger), recorded cause (the brain picks steps, 2 candidates), inferred cause (hypotheses with setup steps, at most 5, a count not a time), else unexplained. Only a full replay (3/3) wins; partial keeps the path as flaky; only 0/3 escalates. Never delays confirmation or filing; a verified shorter path rewrites the same issue. Findings from before it read as not analysed and are backfilled on demand. [`control/src/findings/repro-layers.ts`, `agent/src/repro/analysis.ts`, `control/src/github/filer.ts`] | Recorded paths are long and say nothing about the cause; a developer needs the few steps that matter, and the winning layer tells them what kind of bug it is. |
| F18 | Verification attempts locate every click by its content description, never at the recorded position; each step waits up to the grace period; the trigger's screen is checked first. Each attempt restarts the deterministic path, and a brain-guided attempt signs in first. An attempt that never reaches the trigger is `inconclusive` with a reason. Change symptoms are asked on before and after side by side. Supersedes F10's coordinate replay and `path_failed`. [`agent/src/repro/runner.ts`, `agent/src/repro/gate.ts`] | Positions drift between runs (other data, other layout); a wrong screen or a lost sign-in says nothing about the bug. |
| F19 | Gate walk-back: for a static symptom, "already visible before the last act" moves the trigger instead of rejecting the report. The agent asks the same question on the after-screenshots of the session's recorded acts and scrolls, newest first, on the report's screen only, until the symptom is absent; the earliest step that shows it is the trigger and the finding's step. Any kind of step can be the trigger (scrolls cause bugs too: lazy loading, sticky headers); visible on arrival → the step that reached the screen. `symptom_kind` is required from the brain; missing (older agents) = `static`. Change symptoms are unchanged. [`agent/src/repro/gate.ts`, `agent/src/host/session.ts`] | The brain often reports a few steps late (after a scroll); the bug was real and was rejected. The repro layers add earlier state changes back, so a late trigger still verifies. |

## Runs, claims, defaults

| # | Decision | Reason |
|---|---|---|
| R1 | Hierarchy: **run** (one fleet launch on one build) → **job** (one agent slot; repro jobs may have no run) → **agent session** (one Claude session; new one at the cutoff) → **step** → **sub-steps**. | Matches SPEC §8 and gives repro jobs a home. |
| R2 | Claims are **soft leases** on an area name: 10 min, renewed while the agent works there, released on leave. Others may pass through; steering deprioritises claimed areas. | Spreads agents out without deadlocks. |
| R3 | Discovery randomness default 15%. | Least-visited-first does most of the work; a little randomness avoids ruts. |
| R4 | Default mission timeout 30 min; running without one needs `no_timeout_acknowledged`. | SPEC §8 timeout rule. |
| R5 | Default personas in fixtures: curious first-time user, adversarial tester (fine-grained), large-monitor user (1920×1080). | Covers the three common styles; viewports per SPEC §20. |
| R6 | Brain continuation loop default `resume` (`claude --resume`), stop after 3 idle continuations. Session cutoff default 170k of a 200k window. | SPEC §20: headless sessions stop on their own. |
| R7 | Usage caps default: pause fleet at 60% of the 7-day window; no new job above 80% of the 5-hour window (ignored when the account reports none). | SPEC §11 examples; §20 says 5-hour can be null. |
| R8 | Vision defaults: 32k context, one image per call, identical-screenshot skip at perceptual-hash distance ≤ 2, full-resolution screenshots, describe at temperature 0, max 2 concurrent agents per endpoint (raise for vLLM). | SPEC §20 vision cost rules; vLLM batches 8 concurrent requests without slowing down. |
| R9 | Dashboard live feed uses **Server-Sent Events** (`/projects/{id}/events`), not a second WebSocket. | One-way, works through proxies, trivial in browsers. |
| R10 | Dashboard auth: session cookie after `POST /auth/login`; automation uses bearer API tokens; agent tokens are a separate scope. | SPEC §13 access defaults. |

## Control (M1 W1)

| # | Decision | Reason |
|---|---|---|
| C1 | **Hono** on `@hono/node-server` for HTTP; the agent socket uses `ws` (`noServer`) on the same port. [`control/src/http/app.ts`, `control/src/server.ts`] | Small, Fetch-API based (contract tests call `app.request()` without a socket), and the route table maps 1:1 onto it. |
| C2 | Handlers are registered **from `API_ROUTES`**: params, query and body are parsed with the route's schemas and the result with its `response` schema. A response that fails its schema is a 500, never sent. | The contract can't drift silently. |
| C3 | Map replay order = **arrival order** (`observations.rowid`). The route prediction and the grey-zone vision answer are stored raw (`observation_hints`), anchored on observation ids; corrections replay at the point they were made. [`0002_control_core.sql`] | A full rebuild makes exactly the decisions the incremental path made; tested on the fixture data. |
| C4 | **Derived ids are content hashes** (screen = hash of its canonical observation, transition = hash of from/action/to). | Ids stay stable across recomputes, so links, findings and dashboard URLs keep working. |
| C5 | Identity pre-filter (v3): the normalised area is a **hint** (singular words, synonyms such as login = sign in); a screen in another area needs the same layout and the text at the grey-zone floor after `cross_area_penalty`. An overlay is open on both or neither; overlays match on normalised name + area, not on the kind beneath. Grey-zone candidates share the full key. Until the vision check answers, a grey-zone observation sits provisionally on the best candidate; a different answer replays the map. [`control/src/map/state.ts`] | With e5 every structural string scores 0.93-0.98, so the key does the coarse split (spike S0); a hard area filter never compared "Task" with "Tasks". |
| C5a | **Layout key** = identity key + nav + regions + control labels, without title, counters or content. After the exact-key check, an observation whose layout key equals a same-key screen's canonical joins that screen (`exact_key`), whatever the embedding says. No layout key when the title is a visible tab, link or button label (the title names the screen) or the structure is thin (< 2 regions or < 2 control labels); those go through cosine and the grey zone as before. Maps built before the rule get a one-time merge at start: one ordinary merge correction per group, `created_by: system:layout-merge`, undoable. [`control/src/memory/identity.ts`, `control/src/map/state.ts`] | A board filtered to another project has that project's name as its heading; the title pulled the embedding below the floor and split it into "Board › Dashboard (2)". |
| C5b | **Layout signature** (identity v3): control computes a 48 × 30 edge-density grid of each observation's screenshot (`observation_visuals`), theme- and contrast-independent. Same area + layout similarity ≥ `visual_match_threshold` = same page with other data (another kind: halfway to 1); below `visual_doubt_floor` = clearly another page. Overlays never match on the picture (a dropdown changes few pixels). [`control/src/map/visual.ts`] | The text embeds the record's title and content, so one task page per task ("Tasks › Detail (2…5)"); the layout of the page does not change with the data. |
| C5c | **Review queue** (identity v3): never a self-pair, one open pair per pair of screens, none once the user decided that pair of screens; resolved pairs stay for history and reopen. [`control/src/map/engine.ts` `writePair`] | The queue asked "X vs X" for every grey-zone observation the vision check had already answered. |
| C6 | Merged screens keep **every canonical** of the screens they absorbed. | Look-alikes of the merged screen keep matching it. |
| C7 | Transitions aggregate per-step edges (`step_edges`): previous step's screen → this `act` step's screen, keyed by the normalised instruction. | Idempotent incremental updates; `outcome_count` > 1 flags non-determinism. |
| C8 | Flows = `act` steps with ≥ 2 atomic actions that cross ≥ 2 screens; intent = the instruction; grouped by screen sequence + intent cosine ≥ `flow_intent_threshold`. | No LLM needed; flows only feed coverage (M9). |
| C9 | Durable agent frames must arrive as `last + 1`: duplicates are acked and dropped, a gap or a processing error closes with 4006 (the agent resends). | Nothing is acked that wasn't stored. |
| C10 | Dashboard sessions are server-side rows (cookie `roverqa_session`, 7 days). The first login sets the admin password unless `ROVERQA_ADMIN_PASSWORD` is set. | SPEC §13: password set at first start. |
| C11 | Credentials and secrets are AES-256-GCM in `secrets` (row-bound AAD); key from `ROVER_SECRET_KEY` / `ROVER_SECRET_KEY_FILE` / `encryption_key_ref`, never in the DB. No dev fallback: control refuses to start without a key, and a key fingerprint catches a wrong key at start. | SPEC §10, Settings section; values only leave control inside `job.assign`, and the outbox stores that frame with values blanked (re-resolved on resend). |
| C12 | A manually stopped run ends `completed` with `end_reason: manual_stop` (`cancelled` if no job ever started). | The run still has a report worth reading. |
| C13 | Tests use a deterministic hash embedder; e5 runs only in the real server (cached in `<data_dir>/models`). | CI has no network and stays fast. |
| C14 | The dev seed loads a fixture's derived map as-is; `rebuild-map` re-derives it. | The dashboard sees exactly the fixture ids it was built against. |

## Steering (M1 W2)

| # | Decision | Reason |
|---|---|---|
| S1 | **Element candidates are derived, not stored**: every element any observation of a screen described, keyed by type + stripped label (rows and cards: type + region). Outcomes are raw `element_outcomes` anchored on observation ids. [`control/src/steering/steering.ts`] | Survives map recomputes (M5); one row stands for all rows of a list. |
| S2 | Frontier score = type prior + confidence + few visits + build change + persona fit + seed hint + "same control elsewhere" − distance − claimed area. Weights were tuned on the synthetic-app simulation, where steering reached 61 % of 57 screens in 150 steps vs 40 % for random clicks. [`steering/frontier.ts`] | The simulation is the regression guard for the weights (`test/steering-sim.test.ts`). |
| S3 | Diversity brake waits for **20 steps** before judging shares. | With 8 steps, three steps in a freshly found area already exceeded 25 % and the brake pulled the agent out of it (seen in the simulation). |
| S4 | Claims are leases on **targets** (screen + element key) as well as areas. A pick releases the job's previous target lease. Shortlists never offer a target another job holds. | Spec §21.7; area claims stay soft (R2). |
| S5 | A route avoids edges whose last `route.edge_broken` is newer than their last traversal, but uses them when no other path exists. | A broken route is a finding candidate, not a dead end for the map. |
| S6 | Picks are attributed findings by time: a finding belongs to its job's latest pick before it was reported. | R2 compares findings per override vs per shortlist pick without extra fields on findings. |
| S7 | Discovery randomness default **20 %** (supersedes R3's 15 %), set in the contract with the steering RPC registration. Each shortlist slot is a score-weighted random draw with that probability. | Spec §21.9 ("~20 % of targets"). |

## W2 polish

| # | Decision | Reason |
|---|---|---|
| W1 | **`PATCH /projects/{id}` is a true partial update**: the body schema (`ProjectPatch`) has no defaults; control deep-merges objects, replaces arrays only when given, and `null` clears. [`shared/src/config.ts patchSchema`, `control/src/util/merge.ts`] | A partial body used to reset personas, the GitHub target and the reset URL to defaults (seen in a live test). |
