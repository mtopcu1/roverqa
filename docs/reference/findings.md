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
| Last act | A failed act (`verified: false`, even after the deep-locate retry) never becomes a suspect. `verified: null` (Escape, hover, scroll) is left to the symptom check. |
| Before / after | After a `yes`, the same question is asked on the same image region (full screen, or the same crop) of the screen before the trigger. `yes` there too → `unclear`: the symptom was already visible. |
| Second click | When the act needed a second try, the gate checks the screen after the first try, then the current screen. Each is compared with the before screen only when it differs from it. |

> [!NOTE]
> Full-screen decisions (Round A). A crop "yes" used to be final, so a wrong crop region (the target moved, a toast sits elsewhere) could decide the verdict. Quality effect: none expected, possibly fewer misses. Measure `check_calls`, `check_input_tokens`, `check_crops` (0 by default) and the gate's pass / `unclear` / reject shares, with the switch on and off.

A failing gate stores the finding as `rejected_at_gate` with `gate.reason`.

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
| Long sessions | Over 25 steps: the last 25 behind the shortest known route, keeping the recorded sign-in in front |
| Drags | Recorded start and end points, replayed as mouse down → move → up |
| Path shown in the issue | Trimmed to state-changing steps (inputs, keys, drags, steps that changed the screen, the trigger); `replay.json` keeps all |

Code: `packages/control/src/findings/repro-plan.ts`, `packages/agent/src/repro/`.

## Dedupe and known limits

| Rule | Detail |
|---|---|
| Same screen + same symptom | Screen id or identity key equal, symptom equal by key or cosine ≥ 0.9 |
| Semantic | Embedding of screen + symptom + intent ≥ `findings.dedupe_threshold` (0.92) |
| When | Suspects against confirmed/filed findings before a repro job; reproduced ones against reproduced/confirmed/filed |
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
| `github.labels` | project | `["rover"]` | Labels on every issue; `severity:Sx`, `area:<area>` and `rover:flaky` are added |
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
| `rover/<finding_id>/steps/<nn>.png` | The recorded screen after each repro step |

Decisions F1–F16 in [decisions.md](decisions.md#findings) explain why each rule is the way it is.
