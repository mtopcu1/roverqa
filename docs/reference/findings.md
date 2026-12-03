# Findings pipeline

Reference for contributors and coding agents: how a suspect becomes a filed issue, the state machine, the gate, repro, dedupe, issue sync and every setting. The user guide is [docs/findings.md](../findings.md); the issue layout is [docs/issue-format.md](../issue-format.md).

## Flow

```mermaid
flowchart LR
  Brain -- report_suspect --> Gate{"Gate:<br/>act verified +<br/>symptom seen?"}
  Gate -- no --> RG[rejected_at_gate]
  Gate -- yes --> KL{Known limit?}
  KL -- yes --> K[known_limit]
  KL -- no --> D1{"Same bug as a<br/>known cluster?"}
  D1 -- yes --> Dup["duplicate:<br/>a sighting of the cluster"]
  D1 -- no --> V["Verification:<br/>layer 1 → 2 → 3 → full path,<br/>3 attempts each, fresh app"]
  V -- "≥ 2 seen, none not seen" --> D2{Duplicate?}
  V -- "seen and not seen" --> F[flaky]
  V -- "≥ 2 not seen, none seen" --> NR[not_reproduced]
  V -- "too few reached the trigger" --> I["inconclusive<br/>+ reason, retried"]
  D2 -- yes --> Dup
  D2 -- no --> C[confirmed]
  C -- "Create GitHub issue / auto-file" --> Filed["filed:<br/>evidence branch + issue"]
  Filed -- "label rover:intended" --> K
  Filed -- "closed without the label" --> Fin[finished]
```

## State machine

The allowed transitions are `FINDING_TRANSITIONS` in `packages/shared/src/model/findings.ts`. Control rejects any other move.

| From | To |
|---|---|
| `suspect` | `repro_queued`, `known_limit`, `rejected`, `duplicate` |
| `rejected_at_gate` | `repro_queued` (**Re-run repro** overrides the gate), `rejected` |
| `repro_queued` | `repro_running`, `rejected` |
| `repro_running` | `reproduced`, `flaky`, `not_reproduced`, `inconclusive`, `unconfirmed`, `repro_queued` |
| `reproduced` | `confirmed`, `duplicate`, `rejected` |
| `confirmed` | `filed`, `duplicate` |
| `filed` | `finished` (issue closed), `known_limit` (`rover:intended`) |
| `flaky`, `not_reproduced`, `inconclusive`, `unconfirmed` | `repro_queued` (retry after 24 h), `dropped`, `rejected` |
| `dropped`, `rejected`, `known_limit` | `repro_queued` |
| `duplicate` | `repro_queued` (**Unmerge**: out of the cluster, verified on its own) |
| `finished` | none (final) |

## Gate

Runs in the agent when the brain calls `report_suspect` (`packages/agent/src/repro/gate.ts`); control decides from the facts the agent sends (`packages/control/src/findings/gate.ts`).

| Check | Rule |
|---|---|
| Symptom check | The brain must give a yes/no `symptom_check` question. The vision model answers it on the full screenshot (`vision_cost.symptom_decision_on_full`, default). With the switch off: on a crop around the last target first, then on the full screen. Only `yes` passes. |
| Last act | A failed act (`verified: false`, even after the deep-locate retry) never becomes a suspect, except with `response.reaction: none`: nothing changed within `grace_ms`, also not after a second click on the same element (a **No reaction** finding). `verified: null` (Escape, hover, scroll) is left to the symptom check. |
| Before / after | After a `yes`, the same question is asked on the same image region (full screen, or the same crop) of the screen before the last act. `yes` there too: the symptom was already visible, so that act didn't cause it. For a static symptom this never rejects the report: it moves the trigger (walk-back, next row). The repro never asks it: a replay that ends on the symptom reproduces it, and the screen before the trigger is attached only as evidence. |
| Walk-back | Static symptoms only. The same question is asked on the after-screenshots of the session's recorded steps (acts and scrolls), newest first, while they are on the report's screen, and stops at the first one where the symptom is absent: one vision call per step, at most `STEP_HISTORY` = 20 steps. The earliest step that shows it becomes the trigger and the finding's step, whatever kind of step it is (click, select, typing, scroll). Visible on the first captured frame of the screen: the trigger is the step that arrived there. A scroll that only reveals an older bug is a valid trigger: layer 2 adds the earlier state changes back. |
| Symptom kind | `symptom_kind` is required in `report_suspect`. A report without it (older agents) is stored as `static`. `change` symptoms keep the before/after question and never walk back. |
| Grace period | When the first screenshot after an act shows no change, the agent keeps checking (local pixel diffs every `GRACE_CHECK_MS` = 250 ms, no vision calls) for up to `timeouts.grace_ms`. A change in that window ends the wait; later than `timeouts.slow_response_ms` it raises a **Slow response** suspect (`kind: slow_response`, S4, decided by the measured time). |
| Second click | Only after the whole grace period. The gate checks the screen at the end of the grace period ("first try"), then the current screen. Each is compared with the before screen only when it differs from it. A change symptom asks its before/after question on the first-try frame, then on the current screen; the check image is the frame that was judged. |

> [!NOTE]
> Full-screen decisions (Round A). A crop "yes" used to be final, so a wrong crop region (the target moved, a toast sits elsewhere) could decide the verdict. Quality effect: none expected, possibly fewer misses. Measure `check_calls`, `check_input_tokens`, `check_crops` (0 by default) and the gate's pass / `unclear` / reject shares, with the switch on and off.

A failing gate stores the finding as `rejected_at_gate` with `gate.reason`.

## Symptom check

The yes/no question the brain writes at report time (`symptom_check`, "yes" = the bug is there). The gate and every verification attempt ask the same question. The brain also picks its kind (`symptom_kind`):

| Kind | When | Images | Example question |
|---|---|---|---|
| `static` (default) | The bug is visible in one frame: wrong text, a contradiction, layout, an error | The screen after the trigger | "Is the upper number in 'Showing X–Y of Z' larger than Z?" |
| `change` | The bug is the reaction to the trigger: a count that doesn't drop after a delete, still signed in after **Sign out** | Before and after the trigger, in one question | "Image 1 is before the delete, image 2 after: is the total task count the same in both?" |

Question rules:

- No numbers, names or items that only exist in the agent's session: name the role ("the deleted task"), never "17 tasks".
- A static question states a relation that is wrong on screen, with no history ("right after a task was deleted").
- For a change symptom, the before frame looking like the after frame is the evidence, not a missed click.

`VisionCheck.kind` records how a check was asked; `before_image` is image 1 of a change question.

## Repro

The verification layers ARE the repro: there is no separate full-path round first. A suspect is verified by the shortest path that shows the bug, and the full recorded path runs only when no layer does. "Steps to reproduce" is the path that verified it. User guide: [findings.md](../findings.md#shortest-repro-path).

```mermaid
flowchart LR
  S[suspect] --> L1["Layer 1 direct:<br/>route + trigger, 3×"]
  L1 -- "not confirmed" --> L2["Layer 2 recorded:<br/>brain-picked causes, 3×"]
  L2 -- "not confirmed" --> L3["Layer 3 inferred:<br/>causes + setup, 3×"]
  L3 -- "not confirmed" --> Full["Full recorded path, 3×<br/>(last safety net)"]
  L1 -- "≥ 2/3" --> C[confirmed]
  L2 -- "≥ 2/3" --> C
  L3 -- "≥ 2/3" --> C
  Full -- "≥ 2/3" --> C
  Full -- "otherwise" --> V{"Any attempt<br/>reached the trigger?"}
  V -- "some reproduced" --> Fl[flaky]
  V -- "yes, none reproduced" --> NR[not_reproduced]
  V -- no --> I[inconclusive + reason]
```

| Rule | Value |
|---|---|
| Fresh app | Every verification job, and every attempt in it, starts from a reset app (`target.reset_url` or `target.reset_command`). One app instance per job. |
| Attempts | 3 per layer (`findings.repro_attempts`); each restarts the deterministic path. A brain-guided step after a reset signs in first (`ReproPlan.setup`, the recorded preamble). |
| Paths | Built when the job is assigned, from the current map. A hypothesis whose path can't be built any more runs its stored path and says so. |
| Routes | Map hops located by content description (`locate_prompt`, `center: null`), never by position. No browser Back. A route that only exists from app start is no route in the middle of a path. |
| Trigger | Carries `from_screen`: the screen it was done on. The agent checks it before the trigger; a different screen ends the attempt as `inconclusive` ("route ended on the wrong screen"). Layer 1 routes to this screen. |
| No route | Layer 1 is `skipped` with "layer 1 not possible: no route: …", then layer 2 (or the full path) runs |
| Counting | Only attempts that reached the trigger count (`reproduced`, `not_reproduced`). `error`, `path_failed` and `inconclusive` say nothing about the bug. |
| Verdict | The same count for both sides. ≥ `repro_confirm_min` (2) reproduced and none without the symptom → `reproduced`; anything else → the next layer. After the full path, over all attempts: ≥ `repro_confirm_min` with the symptom over several paths and none without it → `reproduced` (no path is marked verified); some with and some without the symptom → `flaky`; ≥ `repro_confirm_min` without it and none with it → `not_reproduced`; fewer on one side alone, or none that reached the trigger → `inconclusive` with the reason |
| Lost jobs | A crashed or stopped job is `inconclusive` ("no attempt finished (the repro jobs were lost)"), never `not_reproduced` |
| Lost agent, rejection | Two different cases (`control/src/runs/runs.ts`). An agent that disappears while it holds the job (host offline, container gone, agent restarted) is an executor loss: the job is requeued ("lost its agent N times: …; waiting to start again") and fails after 3 losses (`EXECUTOR_LOSSES_TO_FAIL`). An agent that refuses the job is a rejection: the job waits for another agent ("rejected by N agents: …; waiting for another agent") and fails once 3 different agents rejected it (`REJECTIONS_TO_FAIL`). An analysis job fails at the first rejection |
| Deadline | A repro job is stopped 60 min after it started (`repro timed out after 60 min`). Its layer counts it like a lost job: `inconclusive`, retried later |
| Recovery | The verdict is stored on the finding (`pending_verdict_json`) until the status move applies it. The 10-minute sweep and control's start finish what a throw or crash left: a repro job that ended unseen is handled, a stored verdict is applied, a finding left `reproduced` (its dedupe or confirm step threw; the history says so) runs that step again, and a verifying finding with no repro job and no verdict for 10 minutes ends `inconclusive` ("verification lost: …", or "verification failed: …" with the error when handling its job's end kept failing) and its analysis is closed. Handling a job's end is one transaction: a throw leaves the job unhandled for the next sweep |
| Retries | `inconclusive` is retried like `flaky` (24 h, `drop_after_unconfirmed_attempts`). Each retry builds the paths from the next sighting's recording (`path_source`). |
| Turned off | `findings.repro_layers.enabled: false`: only the full recorded path is replayed |
| Timed findings | The plan's `response_check` comes from the finding (`control/src/findings/timing.ts`), with `max_host_load` from `findings.timing_max_host_load`. `slow_response`: an attempt reproduces when the first change comes at or after `slow_response_ms`, or never; `no_reaction`: when nothing changes within `grace_ms`. `first_click` (an "ignores the first click" bug, kind `bug`, from `timing.discovery.reaction: second_click`): measure the first click for `grace_ms`; when it changed nothing and the element is unchanged, locate it again by its description and click it once more (`response.second_click_ms`). No brain fallback; at least 2 reproduced attempts (`TIMING_CONFIRM_MIN`), whatever `repro_confirm_min` says |
| Proof and vision | "No change" counts only with `response.proof` (`screen`: the trigger's `from_screen` matched; `located`: the trigger's pointer action was located by its description, not an AI step); without it the attempt is `inconclusive` ("misclick not ruled out") and no second click is made. `first_click`: a vision check compares the screen before the first click with the screen after the second ("the expected result"); `no_reaction`, and a slow response that never changed: a vision check on the before screen asks if the element is visible and enabled. A late change (after `grace_ms`, before a second click) is `not_reproduced` ("reacted after the grace period (slow response); no second click"), `response_ms` > `grace_ms` |
| Same-replay conflict | The measurement says "bug" and the vision check of that replay says no: the attempt is `inconclusive` with `response.conflict`. A round with a conflict that didn't confirm ends the verification `inconclusive` ("the measured response and the vision check of the same replay disagreed in N replays") without more hypotheses. A replay where the element reacted normally is `not_reproduced` and the layers go on |
| Host load | Every measurement stores `response.host_load` (1-minute load average per CPU; discovery: `timing.discovery.host_load`); the issue and dashboard show it next to the time. A reproduction above `max_host_load` is `inconclusive` ("host busy (load X per CPU)") with `response.host_busy: true`; control counts busy replays by that flag. A round that busy replays could have confirmed ends `inconclusive` ("host busy: … retry later") instead of escalating |
| Long sessions | Over 25 steps: the last 25 behind the shortest known route, keeping the recorded sign-in in front |
| Clicks | Every pointer action (tap, double/right click, hover, drag) is located by its content description (`locate_prompt`, drop target `to_locate_prompt`) and done where it is found now. Recorded coordinates are data only. A pointer action without a description runs as an AI step from the step's instruction. Where located clicks landed is stored per attempt (`ReproAttempt.located`) |
| Waits | After each step the agent waits up to `timeouts.grace_ms` (checked every 250 ms) for the recorded screen, or for any change when nothing was recorded. A description not found yet is looked for again within the same period |
| Breaks | A step that can't run (description not found, AI step failed) redoes the attempt on a fresh app with AI steps from there; then one brain-guided attempt, signed in first (confirmation jobs only). Nothing left to try → `inconclusive`: "replay broke at step N: …", "couldn't get past sign-in" (a preamble step), "route ended on the wrong screen" |
| Change symptoms | One question on the before and after screens side by side (image 1 = before, image 2 = after). Before = the screen after the step marked `capture_before`, else right before the trigger. A brain-guided attempt has no before frame: `inconclusive` |
| Drags | Start and drop target located by description, replayed as mouse down → move → up |
| Date and time inputs | Typing into a `date`, `time`, `datetime-local`, `month` or `week` input (replay, AI steps and the brain) sets the value the text means in the input's format (`25.12.2026` in a day-month-year locale → `2026-12-25`), then reads `input.value` back. Keyboard typing into the segmented field could put every digit into one segment. A value that doesn't read back, or text that isn't such a value, is recorded; an attempt that then didn't see the symptom is `inconclusive` ("a typed value did not stick: …"), never `not_reproduced`. In a live session the act fails with the same message, so the brain sees it. [`agent/src/hands/typed-value.ts`] |
| Path shown in the issue | Trimmed to state-changing steps (inputs, keys, drags, steps that changed the screen, the trigger); `replay.json` keeps all |

`Finding.inconclusive_reason` holds the reason while the finding is `inconclusive`; `ReproAttempt.reason` holds it per attempt.

The dashboard shows these reasons in plain words (`verificationWording`, `packages/dashboard/src/data/verification-wording.ts`) and keeps the stored line under a collapsed **Details** on the finding. The stored line itself doesn't change.

| Stored shape | Shown as |
|---|---|
| `<strategy>: not decided on the agent: <kind>: <detail>; …` | `Replay of the <strategy in words> reached the step, but <each open check>` |
| `rule <id>: checked by the engine on the after frame[: <reason>]` | `the rule check (<rule name, else id>) could not run on the replay screenshot`; the trailing reason as the engine's |
| `engine[, strategy N (<kind>)][: a/b attempts reproduced]: <reason>` | `Engine verdict, …`; `<reason>` in plain words as the engine's |
| `<kind>: met \| not met \| could not tell (<detail>); …` (an engine attempt's vision check) | Each check named, the open ones as above |
| `a typed value did not stick: …`, `host busy (…)`, `the plan's deadline passed …` | One plain sentence each |
| Anything else | The line, whitespace collapsed |

| Strategy | In words |
|---|---|
| `shortened_full_path` | Shortened path from what Rover learned |
| `shortest_visible_path` | Shortest visible path |
| `brain_hypothesis` | Path from a cause hypothesis |
| `full_path` | Full recorded path |

Code: `packages/control/src/findings/flow.ts`, `repro-layers.ts`, `repro-plan.ts`; agent side `packages/agent/src/repro/`.

## Verification boundary

Control verifies a lead through one `VerificationEngine` (`packages/control/src/findings/verification.ts`). Control keeps the finding's status, triage, dedupe and filing. The engine decides what to replay, what the verdict is and what every view shows. It queues its jobs only through a `JobQueue` (`packages/control/src/runs/job-queue.ts`).

The default is `EngineVerification` (`packages/control/src/engine/verification.ts`). While an [engine](engine-contract.md#verification) is enabled, it verifies through the engine's plans. Everything else goes to its `fallback`, `LayeredVerification`.

```mermaid
flowchart LR
  A["Agent WS:<br/>suspect"] --> S[Findings.storeSuspect]
  S --> P["FindingsPipeline<br/>(status, dedupe, filing)"]
  P -- "verify / plan / stop" --> E["VerificationEngine<br/>(default: EngineVerification,<br/>else LayeredVerification<br/>over ReproLayers)"]
  E -- "enqueue / cancel / schedule" --> Q[JobQueue]
  Q --> R["RunsJobQueue:<br/>jobs table + Runs dispatcher"]
  R -- "onReproJob" --> P
  P -- "onJob, then verdict" --> E
  P -- "report" --> F["IssueFiler +<br/>repro PDF"]
```

| `VerificationEngine` method | Does | Called by |
|---|---|---|
| `verify(findingId)` | Start verifying a finding in `repro_queued` | Triage, retries, unmerge |
| `minimise(findingId, force?)` | Shorten the path of a confirmed or filed finding | Confirmation, `analyze_repro`, backfill |
| `owns(jobId)` | The engine's job and its kind (`replay` needs an app, `analysis` asks the brain only) | Scheduler (`needsApp`, `failOnReject`) |
| `plan(job)` / `analysisRequest(job)` | The `JobAssignment` of a replay or analysis job | `Runs` when it assigns a job |
| `verifyAssignment(job)` | Optional. An engine replay job's `verify: { plan, strategy }` | `Runs` when it assigns a job |
| `onJob(job)` / `onAnalysis(r)` | A job changed; the brain answered | Pipeline, on `job.updated` and `repro.analysis` |
| `onAttempt(attempt)` | Optional. An engine replay's `verify.attempt`; returns the repro attempt control stores | Pipeline, on `verify.attempt` |
| `verdict(findingId)` / `clearVerdict(findingId)` | The verdict not applied yet; applied | Pipeline (`applyVerdict`, one transaction with the status move) |
| `stop(findingId, why)` | Cancel open jobs, end the analysis | A user rejects it; reconcile finds it lost |
| `unhandledJobs()` | Jobs that ended while nobody handled them | Reconcile |
| `report(finding)` | What every view shows (next table) | Filing, issue updates, the repro PDF |

| `VerificationReport` field | Holds |
|---|---|
| `attempts`, `reproduced` | The round that confirmed the finding: the attempts of the job of the last reproduced attempt, else of the last round |
| `path`, `short` | The one path the issue and the PDF show: the verified short path when it is no longer than the trimmed recording, else the recording trimmed to state changes |
| `recorded` | For a recorded `path`: each step's index in `repro_path`, so live screenshots stay on their steps |
| `fullPath` | Everything up to the trigger, when it is not `path` |
| `analysis` | The cause analysis, as stored |

| `JobQueue` method | Does | Default (`RunsJobQueue`) |
|---|---|---|
| `enqueue(spec, after?)` | Store a queued repro job for a finding (no run) | A `jobs` row as the reporting session's persona, else the project's first; `job.updated` through `after` |
| `cancel(jobId, why, after?)` | Cancel a job that is still queued; `null` for a missing or handed-out one | Status `cancelled`, `outcome_summary` = `why` |
| `status(jobId)` | The job's status, `null` when there is none | Read from `jobs` |
| `schedule()` | Hand queued jobs to agents now | `Runs.tick()` |
| `onReproJob(projectId, fn)` | Every change of a finding's repro jobs | Event bus `job.updated`, kind `repro` with a `finding_id` |

> [!NOTE]
> Writes inside a layer transaction pass their own `after`: the `job.updated` event waits for the commit, so a write that rolls back announces nothing.

### Use another engine

Registration only: no loader, no setting.

1. Implement `VerificationEngine`. Queue jobs only through `deps.jobs`, and read the map only through `deps.map`. Calls are synchronous (control makes them inside a transaction), so an engine in another process keeps its verification state locally and syncs it in the background. A verdict it reaches in the background goes through `deps.onVerdict(findingId)`.

   ```ts
   import type { VerificationEngine, VerificationEngineDeps } from './findings/verification.js';
   export class <ENGINE_NAME> implements VerificationEngine { constructor(private readonly d: VerificationEngineDeps) {} /* … */ }
   ```

2. Pass its factory to `Control`.

   ```ts
   const ctl = new Control({ verificationEngine: (deps) => new <ENGINE_NAME>(deps) });
   ```

3. Check it: the boundary tests drive the pipeline through a fake engine.

   ```bash
   pnpm --filter @roverqa/control exec vitest run test/verification-engine.test.ts test/verification-report.test.ts
   ```

| Symptom | Cause | Fix |
|---|---|---|
| `findingsFlow.layers` throws "not the layered one" | Only the default engine has `ReproLayers` | Go through `findingsFlow.engine` |
| The issue says `3 / 3` but the finding has 6 attempts | It counts the confirming round, not earlier rounds | Expected; the history lists every round |
| A job never reaches the engine's `onJob` | `owns(jobId)` returns `null` for it | Return the job's kind from `owns` |

## Layers

The winning layer says what the bug needs, not which steps were recorded. Code: `packages/control/src/findings/repro-layers.ts`, agent side `packages/agent/src/repro/analysis.ts`.

| Layer | Candidate path | Brain | Candidates |
|---|---|---|---|
| 1 `direct` | Preamble (recorded sign-in) + the shortest map route to the trigger's from-screen + the trigger, verbatim | no | 1 |
| 2 `recorded` | The recorded steps the brain picks as causes, map routes between them, the trigger | 1 call | `max_candidates` (2) |
| 3 `inferred` | Layer 2's steps plus setup actions (`wait`, `reload`, `scroll`, `act`) at given places; the brain gets everything layers 1 and 2 tried | 1 call | `max_hypotheses` (3) |
| `unexplained` | Only the full recorded path reproduced it | | |

### Rules

| Rule | Value |
|---|---|
| When | During verification: the layers are the repro. Confirmed or filed findings without an analysis (from before) get one through the backfill or `analyze_repro`. |
| Replay | One ordinary repro job per candidate, `purpose: 'shorten'` (exact replay, no brain fallback), `findings.repro_attempts` (3) attempts on a fresh app. The full path is `purpose: 'confirm'`. |
| Verdict | ≥ `repro_confirm_min` → the layer wins; `verified` when every attempt that reached the trigger reproduced. Fewer → the next candidate, then the next layer; the best partial path is kept if nothing better confirms (`flaky`). |
| Cap | Layer 3 stops after `max_hypotheses` (3) hypotheses, never after a time limit. A verification that tried them all without a confirmation ends `not_reproduced` with the layer `unexplained` ("Cause not found", retryable) and says so in its note and history. Every `unexplained` ending shows the full recorded path (its step count, not 0) with the best recorded pick marked `likely`; hypotheses not tried are `skipped` |
| Waits | A layer-3 `wait` may be at most the time that really passed before that step in the discovery session (step timestamps, the brain's think time included). A longer one is `skipped`: "a wait of 300 s is longer than the 2.4 s that passed there in the discovery session" |
| Duplicates | A candidate path equal to one already tried is `skipped` |
| Attempts | While verifying: stored with `purpose = 'confirm'`, so they are `Finding.repro_attempts`. Backfill and re-runs: `purpose = 'shorten'`, the verification's attempts stay. |
| Re-run | `analyze_repro` cancels the open jobs, replaces the log and starts again; late results are ignored |
| Agents | Layers 2 and 3 are repro jobs with `repro: null` and a `repro_analysis` request. The agent asks its brain once (no tools, 10 min) and answers with `repro.analysis`. An agent that rejects the job fails it at once. The layer then gives nothing (note `<LAYER>: the analysis job failed without an answer`) and the analysis goes on to the next layer. |
| Setup steps | The agent performs them (`wait` in 1 s slices, `reload`, `scroll`, `act` through the vision agent); exact replay for every other step |
| Chains | Layers 2 and 3 add the links of a chain of state changes the brain left out: the fields typed earlier on the same screen visit (the form a submit sends), and the step that typed a name a needed step acts on, through the step that left that screen (the Save that created it). Added steps are `cause` steps with `relevance: likely` and the reason ("creates "buy milk", which "delete the task" uses"). Layer 1 adds only the trigger's own typed fields. Code: `chainSteps` |
| Multi-screen change symptoms | A change symptom shown on another screen than the trigger's (delete in the list, the count on the dashboard): the path visits that screen after the preamble, before anything changes, and marks the step that got there `capture_before`. The full path marks the last visit of that screen before the trigger. No route there: the before image is the screen before the trigger, and the hypothesis says so. Code: `symptomScreen` |

### Data

`Finding.repro_analysis` (`ReproAnalysis` in `packages/shared/src/model/findings.ts`), stored in `findings.repro_analysis_json` (migration `0008_repro_layers.sql`):

| Field | Meaning |
|---|---|
| `status`, `stage` | `queued` / `running` / `done` / `error`; the layer being tried, or `full` |
| `layer`, `verified`, `flaky`, `cause` | The result; `cause` is one line for `recorded` and `inferred` |
| `short_path`, `full_path` | `ReproStep[]` with `role` (`preamble`, `route`, `step`, `cause`, `setup`, `trigger`), `relevance` (`verified` / `likely`) and `reason` |
| `hypotheses` | The hypothesis log: every candidate with its layer, rank, causes or setup, path, status, replay counts and job |
| `metrics` | `replays`, `analyses` (brain calls), `steps_before`, `steps_after` |

`repro_layer_jobs` maps the analysis and replay jobs back to their finding and hypothesis.

| State (`reproLayerState`) | When | Badge |
|---|---|---|
| a layer | `status: 'done'` | the layer |
| `analysing` | `queued` or `running` | **Finding the shortest path** |
| `not_analysed` | Confirmed or filed with no analysis (`repro_analysis` null, e.g. from before 0008) or one that ended in `error` | **Not analysed yet**, never **Cause not found** |

### API

| Route | Does |
|---|---|
| `POST /api/v1/findings/<FINDING_ID>/actions` `{"action": "analyze_repro"}` | Analyse one confirmed or filed finding again (`409` otherwise, or when turned off) |
| `POST /api/v1/projects/<PROJECT_ID>/findings/analyze-repro` | Backfill: start the analysis for every `not_analysed` finding, oldest first. Returns `{project_id, started, skipped}` |
| `GET /api/v1/projects/<PROJECT_ID>/findings/repro-log` | The hypothesis logs of the project's analysed findings, as JSON |
| `GET /api/v1/projects/<PROJECT_ID>/findings` | The findings list. Each item leaves out `repro_path` and the analysis' `short_path`, `full_path` and `hypotheses`, and gives `repro_steps` (the recorded path's length) instead. `reported_by` names the agent whose step reported it (`null` when that agent's record is gone) |
| `GET /api/v1/projects/<PROJECT_ID>/findings/paths` | Each finding's `short` (direct) and `full` path, in the list's order and with its filters |
| `GET /api/v1/findings/<FINDING_ID>` | One finding with every path |

Run metrics count the layers under `repro_layers` (generated table in [settings.md](settings.md)).

### Issue

The filer shows the engine's report (`issueView(finding, report)`): the short path when it is verified and no longer than the recorded path, else the recorded path trimmed to state changes. The **Reproduced** row and the `rover:flaky` label count the round that confirmed the finding. **Full path (N steps)** follows, collapsed, when the steps are shorter than the full path. A body over 60,000 characters is shortened and links to `report.md` ([issue-format.md](../issue-format.md#rules)).

### Direct path in every view

The issue and the repro PDF show the verification report's `path`; the dashboard shows `directPath(finding)` and `fullPath(finding)` (`@roverqa/shared`).

| View | Shown first | Full path |
|---|---|---|
| Finding page, **Map → Flows** | `directPath`; else the status line, or **Cause not found** | Collapsed **Full path (N steps)**, mounted only when opened |
| Issue | `VerificationReport.path` (above) | `<details>` **Full path (N steps)** |
| Repro PDF | `VerificationReport.path`, one page per step, live screenshots by `recorded` | Appendix, text only (`fullPathAppendix` of `fullPath`), when it differs from what was shown |

The status line is `findingStatusLine` (dashboard): the pipeline's `statusLine` while the finding is in `GET /projects/{id}/pipeline`, else its status, issue and direct-path state. When the analysis of a filed finding finishes, `IssueFiler.updateRepro` patches the same issue ([issue-format.md](../issue-format.md#when-rover-updates-an-issue)).

## Dedupe and known limits

| Rule | Detail |
|---|---|
| Same trigger screen | Screen id or identity key equal. Findings on different screens never cluster |
| Same kind of effect | The same symptom kind (`static` / `change`, missing = static) and the same trigger step type (`act:Tap`, `act:Input`, `scroll`, `route_to`, ...). For a change symptom the trigger element is the same too (equal description, articles ignored, or cosine ≥ `findings.dedupe_threshold`): "Delete" and "Sign out" are different bugs however alike the wording |
| Same symptom | Title + actual equal by `dedupe_key` or embedding cosine ≥ `findings.dedupe_threshold` (0.92) |
| No cross-screen rule | The former semantic rule (screen + symptom + intent embedded together) is gone: "stays the same" / "still" texts embed close for any two change symptoms |
| Engine lead group | A lead's group is its screen (`before.screen_id`, else `state_id`, else the screen name), its overlay, its rule (`rule:<rule_id>`, the intuition question, or `app_vs_itself`), the metric it measured and, for a change, the element acted on. A new lead whose group already has an open finding is a sighting of it, whatever the wording: the engine raises the same lead again from every fact that shows it. Once the group's finding is closed (rejected, dropped, ...), the next lead makes a new finding. Stored in `engine_leads.group_key` |
| Agent suspect and engine lead | Only the same trigger screen and the same symptom: the lead is about the fact that showed the effect, not the step the agent reported, so the trigger step and symptom kind aren't compared. A lead's `dedupe_key` uses `observed.effect` without the measurement, so the agent's wording of the same effect matches |
| Slow response, no reaction | Only against the same kind, and only by `dedupe_key` (screen key + kind + element): two slow controls on one screen stay two findings. No embedding rule |
| Unmerge | **Unmerge** on a merged finding (`unmerge` action): it leaves the cluster (the head loses its sighting and one occurrence), goes to `repro_queued` and is verified on its own. `unmerged_from` keeps the head, so the pair never clusters again |
| When | Before any verification: a suspect is clustered onto a finding being verified, waiting for a retry, or confirmed/filed (`CLUSTER_STATUSES`), and gets no job of its own. Reproduced ones are checked again against reproduced/confirmed/filed. |
| Inconclusive head | A new sighting of an `inconclusive` cluster verifies it again at once, with paths from the new recording |
| Sightings | The cluster head lists every report of the bug in `sightings` (itself first); `path_source` is the sighting its verification paths are built from |
| Effect | `duplicate`, pointing at the root; the root's `occurrences` goes up; at most one "seen again" comment per issue per 24 h |
| Known limits | ≥ 70 % of the limit's content words in the suspect, or embedding cosine ≥ `findings.known_limit_threshold` (0.9) |

Code: `packages/control/src/findings/dedupe.ts`.

## Issue sync

Every 10 minutes (with the retry sweep) and on **Findings** page load (`POST /api/v1/projects/<PROJECT_ID>/findings/sync-issues`), control reads the issues of filed findings:

| Issue state | Finding becomes |
|---|---|
| Labelled `rover:intended` | `known_limit`; the issue title joins the project's `known_limits` (case-insensitive, once) |
| Closed without the label | `finished` |

Per-finding GitHub errors are returned, not thrown. No webhooks are needed.

## Settings

| Setting | Where | Default | Meaning |
|---|---|---|---|
| `github.repo` | project | none | `owner/name` for issues and evidence |
| `github.evidence_branch` | project | `rover-evidence` | Branch with `rover/<finding_id>/…` evidence (created as an orphan branch) |
| `github.labels` | project | `["rover"]` | Labels on every issue; `severity:Sx`, `area:<area>`, `rover:flaky` and `rover:repro-<layer>` are added |
| `github.token_ref` | project | `env:GITHUB_TOKEN` | `secret:NAME` (recommended) or `env:NAME` |
| `github.auto_file` | project | `false` | File confirmed findings without the dashboard action |
| `target.reset_url` / `target.reset_command` | project | none | Fresh app between repro attempts |
| `pinning.frozen_clock`, `pinning.data_seed` | project | none | What the app pins, shown in the issue's environment table |
| `known_limits` | project | `[]` | By-design limits; matching suspects close as `known_limit` |
| `findings.repro_attempts` | settings | 3 | Attempts per repro job |
| `findings.repro_confirm_min` | settings | 2 | Reproduced attempts needed to confirm |
| `findings.retry_unconfirmed_after_hours` | settings | 24 | Wait before retrying `flaky` / `not_reproduced` |
| `findings.drop_after_unconfirmed_attempts` | settings | 4 | Repro rounds before `dropped` |
| `findings.dedupe_threshold` | settings | 0.92 | Embedding cosine for the same symptom (and, for change symptoms, the same trigger element) |
| `findings.seen_again_throttle_hours` | settings | 24 | At most one "seen again" comment per issue in this window |
| `findings.known_limit_threshold` | settings | 0.9 | Embedding cosine for known-limit matches |
| `findings.timing_max_host_load` | settings | 1 | Highest host load (1-minute load average per CPU) a timing reproduction may be measured at; above it the replay is `inconclusive` ("host busy") |
| `findings.repro_layers.enabled` | settings | `true` | Verify through layers 1–3 before the full path; off: only the full recorded path is replayed |
| `findings.repro_layers.max_candidates` | settings | 2 | Layer 2: candidate paths replayed |
| `findings.repro_layers.max_hypotheses` | settings | 3 | Layer 3: hypotheses replayed at most (a count, not a time) |
| `findings.repro_layers.inferred` | settings | `true` | Try layer 3; off: what layers 1 and 2 can't shorten is `unexplained` |

## Evidence branch

Committed through the git data API (blobs → tree → commit → ref), so the target's code history stays untouched. Issues link images as `raw/<commit-sha>/<path>`, which renders for repo members.

| Path | Content |
|---|---|
| `rover/<finding_id>/report.md` | The whole issue body, never shortened, with relative image links |
| `rover/<finding_id>/repro.pdf` | The full repro as one PDF: a cover and one page per step ([issue-format.md](../issue-format.md#repro-pdf)) |
| `rover/<finding_id>/replay.json` | The repro path in Rover's replay format (`roverqa-replay/1`), exact actions |
| `rover/<finding_id>/replay.yaml` | The short replay shown in the issue's "For agents" section |
| `rover/<finding_id>/symptom.png` | What the symptom check looked at (the full screenshot; a crop only with `symptom_decision_on_full: false`) |
| `rover/<finding_id>/symptom-before.png` | The same region before the trigger |
| `rover/<finding_id>/repro-<n>.png` | The check image of each reproduced attempt |
| `rover/<finding_id>/steps/<nn>.png` | The recorded screen after each repro step. For a trigger that needed a second click, the caption says "(after the second click)" |
| `rover/<finding_id>/timing-<n>.png` | Timed findings: before the click, after the grace period (or the first change), after the second click, with their captions |

Decisions F1–F17 in [decisions.md](decisions.md#findings) explain why each rule is the way it is.
