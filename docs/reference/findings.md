# Findings pipeline

Reference for contributors and coding agents: how a suspect becomes a filed issue, the state machine, the gate, repro, dedupe, issue sync and every setting. The user guide is [docs/findings.md](../findings.md); the issue layout is [docs/issue-format.md](../issue-format.md).

## Flow

```mermaid
flowchart LR
  Brain -- report_suspect --> Gate{"Gate:<br/>act verified +<br/>symptom seen?"}
  Gate -- no --> RG[rejected_at_gate]
  Gate -- yes --> KL{Known limit?}
  KL -- yes --> K[known_limit]
  KL -- no --> D1{"Same as a confirmed bug?"}
  D1 -- yes --> Dup["duplicate<br/>occurrences +1"]
  D1 -- no --> Repro["Repro job:<br/>3 attempts on a fresh app"]
  Repro -- "≥ 2/3" --> D2{Duplicate?}
  Repro -- "1/3" --> F[flaky]
  Repro -- "0/3" --> NR[not_reproduced]
  D2 -- yes --> Dup
  D2 -- no --> C[confirmed]
  C -- "File issue / auto-file" --> Filed["filed:<br/>evidence branch + issue"]
  Filed -- "label rover:intended" --> K
  Filed -- "closed without the label" --> Fin[finished]
  C -. "after confirming and filing" .-> RL["Repro cause analysis:<br/>shortest path, layer badge"]
  RL -. "verified shorter path" .-> Filed
```

## State machine

The allowed transitions are `FINDING_TRANSITIONS` in `packages/shared/src/model/findings.ts`. Control rejects any other move.

| From | To |
|---|---|
| `suspect` | `repro_queued`, `known_limit`, `rejected`, `duplicate` |
| `rejected_at_gate` | `repro_queued` (**Retry repro** overrides the gate), `rejected` |
| `repro_queued` | `repro_running`, `rejected` |
| `repro_running` | `reproduced`, `flaky`, `not_reproduced`, `unconfirmed`, `repro_queued` |
| `reproduced` | `confirmed`, `duplicate`, `rejected` |
| `confirmed` | `filed`, `duplicate` |
| `filed` | `finished` (issue closed), `known_limit` (`rover:intended`) |
| `flaky`, `not_reproduced`, `unconfirmed` | `repro_queued` (retry after 24 h), `dropped`, `rejected` |
| `dropped`, `rejected`, `known_limit` | `repro_queued` |
| `finished`, `duplicate` | none (final) |

## Gate

Runs in the agent when the brain calls `report_suspect` (`packages/agent/src/repro/gate.ts`); control decides from the facts the agent sends (`packages/control/src/findings/gate.ts`).

| Check | Rule |
|---|---|
| Symptom check | The brain must give a yes/no `symptom_check` question. The vision model answers it on the full screenshot (`vision_cost.symptom_decision_on_full`, default). With the switch off: on a crop around the last target first, then on the full screen. Only `yes` passes. |
| Last act | A failed act (`verified: false`, even after the deep-locate retry) never becomes a suspect, except with `response.reaction: none`: nothing changed within `grace_ms`, also not after a second click on the same element (a **No reaction** finding). `verified: null` (Escape, hover, scroll) is left to the symptom check. |
| Before / after | After a `yes`, the same question is asked on the same image region (full screen, or the same crop) of the screen before the trigger. `yes` there too → `unclear`: the symptom was already visible. |
| Grace period | When the first screenshot after an act shows no change, the agent keeps checking (local pixel diffs every `GRACE_CHECK_MS` = 250 ms, no vision calls) for up to `timeouts.grace_ms`. A change in that window ends the wait; later than `timeouts.slow_response_ms` it raises a **Slow response** suspect (`kind: slow_response`, S4, decided by the measured time). |
| Second click | Only after the whole grace period. The gate checks the screen at the end of the grace period ("first try"), then the current screen. Each is compared with the before screen only when it differs from it. |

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

A repro job runs on a fresh app (reset before each attempt via `target.reset_url` or `target.reset_command`).

```mermaid
flowchart LR
  A["Replay recorded steps<br/>(exact actions, typed text)"] -- "screen differs from<br/>recording (phash)" --> B["AI-located steps<br/>from the break"]
  B -- breaks too --> C["One brain-guided attempt"]
  A --> S{"Symptom check<br/>+ before/after"}
  B --> S
  C --> S
```

| Rule | Value |
|---|---|
| Attempts per job | 3 (`findings.repro_attempts`) |
| Verdict | ≥ 2 → `reproduced`, 1 → `flaky`, 0 → `not_reproduced` |
| Timed findings | The plan's `response_check` comes from the finding (`control/src/findings/timing.ts`). `slow_response`: an attempt reproduces when the first change comes at or after `slow_response_ms`, or never; `no_reaction`: when nothing changes within `grace_ms`. Both skip the vision check and the brain fallback, store `response.response_ms` per attempt, and need at least 2 reproduced attempts (`TIMING_CONFIRM_MIN`), whatever `repro_confirm_min` says. `first_click` (an "ignores the first click" bug): wait like discovery did, then ask the symptom question |
| Long sessions | Over 25 steps: the last 25 behind the shortest known route, keeping the recorded sign-in in front |
| Drags | Recorded start and end points, replayed as mouse down → move → up |
| Path shown in the issue | Trimmed to state-changing steps (inputs, keys, drags, steps that changed the screen, the trigger); `replay.json` keeps all |

Code: `packages/control/src/findings/repro-plan.ts`, `packages/agent/src/repro/`.

## Repro cause analysis

After a finding is confirmed (and filed, with `auto_file`), control looks for the shortest path that still reproduces it. User guide: [findings.md](../findings.md#shortest-repro-path). Code: `packages/control/src/findings/repro-layers.ts`, agent side `packages/agent/src/repro/analysis.ts`.

It classifies the bug, not the steps: the winning layer says what the bug needs.

| Layer | Candidate path | Brain | Candidates |
|---|---|---|---|
| 1 `direct` | Preamble (recorded sign-in) + the shortest map route to the trigger's screen + the trigger, verbatim | no | 1 |
| 2 `recorded` | The recorded steps the brain picks as causes, map routes between them, the trigger | 1 call | `max_candidates` (2) |
| 3 `inferred` | Layer 2's steps plus setup actions (`wait`, `reload`, `scroll`, `act`) at given places; the brain gets everything layers 1 and 2 tried | 1 call | `max_hypotheses` (5) |
| `unexplained` | None reproduced: the full path stands | | |

### Rules

| Rule | Value |
|---|---|
| When | After confirmation and auto-filing, never before. Confirmation and filing don't wait for it. |
| Replay | One ordinary repro job per candidate, `purpose: 'shorten'`, `findings.repro_attempts` (3) attempts on a fresh app |
| Verdict | Every attempt → the layer wins (`verified: true`). Some → kept, `flaky: true`, no escalation. None → the next candidate, then the next layer. |
| Cap | Layer 3 stops after `max_hypotheses` replays, never after a time limit |
| Duplicates | A candidate path equal to one already tried is `skipped` |
| Attempts | Stored with `purpose = 'shorten'`; `Finding.repro_attempts` stays the confirmation rounds |
| Re-run | `analyze_repro` cancels the open jobs, replaces the log and starts again; late results are ignored |
| Agents | Layers 2 and 3 are repro jobs with `repro: null` and a `repro_analysis` request. The agent asks its brain once (no tools, 10 min) and answers with `repro.analysis`. An agent that rejects the job fails it, and the layer counts as not reproduced. |
| Setup steps | The agent performs them (`wait` in 1 s slices, `reload`, `scroll`, `act` through the vision agent); exact replay for every other step |

### Data

`Finding.repro_analysis` (`ReproAnalysis` in `packages/shared/src/model/findings.ts`), stored in `findings.repro_analysis_json` (migration `0008_repro_layers.sql`):

| Field | Meaning |
|---|---|
| `status`, `stage` | `queued` / `running` / `done` / `error`; the layer being tried |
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

Run metrics count the layers under `repro_layers` (generated table in [settings.md](settings.md)).

### Issue

The filer shows `issueView(finding)`: the short path when it is verified and no longer than the recorded path, else the recorded path trimmed to state changes. **Full path (N steps)** follows, collapsed, when the steps are shorter than the full path.

### Direct path in every view

`directPath(finding)` and `fullPath(finding)` (`@roverqa/shared`) decide what each view shows.

| View | Shown first | Full path |
|---|---|---|
| Finding page, **Map → Flows** | `directPath`; else the status line, or **Cause not found** | Collapsed **Full path (N steps)**, mounted only when opened |
| Issue | `issueView` (above) | `<details>` **Full path (N steps)** |
| Repro PDF | `directPath`, else the recorded path, as one page per step | Appendix, text only (`fullPathAppendix`), when longer than what was shown |

The status line is `findingStatusLine` (dashboard): the pipeline's `statusLine` while the finding is in `GET /projects/{id}/pipeline`, else its status, issue and direct-path state. When the analysis of a filed finding finishes, `IssueFiler.updateRepro` patches the same issue ([issue-format.md](../issue-format.md#when-rover-updates-an-issue)).

## Dedupe and known limits

| Rule | Detail |
|---|---|
| Same screen + same symptom | Screen id or identity key equal, symptom equal by key or cosine ≥ 0.9 |
| Slow response, no reaction | Only against the same kind, and only by `dedupe_key` (screen key + kind + element): two slow controls on one screen stay two findings. No embedding rule |
| Semantic | Embedding of screen + symptom + intent ≥ `findings.dedupe_threshold` (0.92) |
| When | Suspects against confirmed/filed findings before a repro job; reproduced ones against reproduced/confirmed/filed |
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
| `findings.dedupe_threshold` | settings | 0.92 | Embedding cosine for the semantic dedupe rule |
| `findings.seen_again_throttle_hours` | settings | 24 | At most one "seen again" comment per issue in this window |
| `findings.known_limit_threshold` | settings | 0.9 | Embedding cosine for known-limit matches |
| `findings.repro_layers.enabled` | settings | `true` | Run the repro cause analysis after confirmation |
| `findings.repro_layers.max_candidates` | settings | 2 | Layer 2: candidate paths replayed |
| `findings.repro_layers.max_hypotheses` | settings | 5 | Layer 3: hypotheses replayed at most (a count, not a time) |
| `findings.repro_layers.inferred` | settings | `true` | Try layer 3; off: what layers 1 and 2 can't shorten is `unexplained` |

## Evidence branch

Committed through the git data API (blobs → tree → commit → ref), so the target's code history stays untouched. Issues link images as `raw/<commit-sha>/<path>`, which renders for repo members.

| Path | Content |
|---|---|
| `rover/<finding_id>/report.md` | The issue body with relative image links |
| `rover/<finding_id>/repro.pdf` | The full repro as one PDF: a cover and one page per step ([issue-format.md](../issue-format.md#repro-pdf)) |
| `rover/<finding_id>/replay.json` | The repro path in Rover's replay format (`roverqa-replay/1`), exact actions |
| `rover/<finding_id>/replay.yaml` | The short replay shown in the issue's "For agents" section |
| `rover/<finding_id>/symptom.png` | What the symptom check looked at (the full screenshot; a crop only with `symptom_decision_on_full: false`) |
| `rover/<finding_id>/symptom-before.png` | The same region before the trigger |
| `rover/<finding_id>/repro-<n>.png` | The check image of each reproduced attempt |
| `rover/<finding_id>/steps/<nn>.png` | The recorded screen after each repro step. For a trigger that needed a second click, the caption says "(after the second click)" |
| `rover/<finding_id>/timing-<n>.png` | Timed findings: before the click, after the grace period (or the first change), after the second click, with their captions |

Decisions F1–F17 in [decisions.md](decisions.md#findings) explain why each rule is the way it is.
