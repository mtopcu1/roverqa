---
reviewed: 2026-11-30
---

# Issue format

How Rover writes a GitHub issue for a confirmed finding. For maintainers of the target app (who read the top) and for coding agents (who read the bottom). Setup is in [findings.md](findings.md). The formatter is `packages/control/src/github/evidence.ts`; a snapshot of the sample below is in `packages/control/test/__snapshots__/issue-body.md`.

Deeper: [reference/findings.md](reference/findings.md) (the pipeline behind the issue).

<img src="images/issue.png" width="800" alt="An issue Rover filed for the sample app: summary, replay steps and the evidence screenshots">

## Layout

The issue is ordered by attention: what a human needs first is on top, and everything else is collapsed.

```mermaid
flowchart TD
  A["Bold one-sentence summary"] --> B["Facts table<br/>severity · screen · reproduced · found · build"]
  B --> C["Steps to reproduce · Expected · Actual"]
  C --> D["One key screenshot"]
  D --> W["▸ Full path (collapsed)<br/>when the steps are shorter"]
  W --> E["▸ Evidence (collapsed)<br/>repro PDF · step screenshots · checks"]
  E --> F["▸ For agents (collapsed)<br/>replay YAML · sub-steps · environment · ids"]
  F --> G["Footer: how to mark it intended"]
```

| Part | Content | Who reads it |
|---|---|---|
| Summary | One bold sentence: what goes wrong, and where | Everyone |
| Facts | Severity, Screen, Reproduced (`3 / 3 on a fresh app`, the round that confirmed it), Found (`run #14 · persona "…" · date`), Build | Triage |
| Steps / Expected / Actual | Numbered steps with visible labels in **bold** and typed text as `code`, exactly as typed; short sentences. The shortest verified path when Rover found one, with one line naming its layer ([below](#steps-to-reproduce)) | The developer fixing it |
| Response time | Slow response, no reaction and "ignores the first click" only. The time measured at discovery and on each replay (grouped per repro round: layer and hypothesis), the grace period and the limit. The rows read as on the finding page | The developer fixing it |
| Key screenshot | The image the symptom check confirmed | Everyone |
| **Full path (N steps)** | Everything Rover did up to the trigger, the steps that matter marked `cause`, `setup` or `trigger` with `verified` or `likely`. Only when the steps above are shorter | Someone who wants the whole story |
| **Evidence** | **Full repro as PDF** link; a table Step · Screenshot · What Rover saw; before/after images. Timed findings: the three captioned frames (before the click, after the wait, after the second click). **Checks** (vision check with its answer and count, act check, duplicates) | A doubtful reviewer |
| **For agents** | Replay YAML, Midscene sub-steps with pixel points, environment table, ids line | Coding agents, Rover itself |

## Rules

| Rule | Why |
|---|---|
| The top part fits on one screen | Triage reads only this |
| No coordinates or ids above the fold | They mean nothing to a human; they live under **For agents** |
| "Probably: …" when Rover is unsure about a cause | Rover sees the screen, not the code |
| Screenshots link as `https://github.com/<OWNER>/<REPO>/raw/<SHA>/<PATH>` | Pinned to the evidence commit, so images never change |
| Credentials show as `‹secret›`, never their value or name: in the title, body, comments, evidence files, commit messages and the PDF | Issues are often public |
| Short sentences | Easier to scan |
| The body stays under 60,000 characters | GitHub refuses an issue over 65,536. A longer body is shortened: long text is cut, then **Full path** and the replay are left out, and a line links to `report.md` on the evidence branch, which keeps everything |

## Title and labels

```text
[<SEVERITY>] <SCREEN>: <WHAT_HAPPENS> when <ACTION>
```
- At most 90 characters, no ending period. Longer titles end with `…`.

| Severity | Meaning |
|---|---|
| `S1` | Data loss, crash, security, or a core flow is impossible |
| `S2` | Feature broken |
| `S3` | Wrong but usable |
| `S4` | Cosmetic or wording |

| Label | When |
|---|---|
| `rover-qa` | Every Rover issue: the project's `github.labels` (the form prefills `rover-qa`; the API default is `rover`) |
| `severity:S1` … `severity:S4` | Always |
| `area:<area>` | The map area of the screen, lower-case with dashes (`area:tasks`, `area:paramètres-du-compte`), cut to GitHub's 50-character label limit |
| `rover:performance` | A **Slow response**: the screen changed later than `timeouts.slow_response_ms` ([findings.md](findings.md#slow-response-and-no-reaction)) |
| `rover:no-reaction` | A **No reaction**: nothing changed within `timeouts.grace_ms`, also not after a second click |
| `rover:flaky` | Reproduced only 1 of 3 times in the round that confirmed it, or the shortest path reproduced on some replays only |
| `rover:repro-direct` | The bug needs no history: sign-in, the route to the screen, the trigger |
| `rover:repro-recorded` | Recorded steps cause it: the steps to reproduce are those steps and the trigger |
| `rover:repro-inferred` | It needs a setup step Rover inferred (a wait, a reload, …) |
| `rover:repro-unexplained` | Rover couldn't find the cause: the recorded path is the repro |
| `rover:intended` | Set by a **human**: the behaviour is by design |

A `rover:repro-*` label appears once the [shortest repro path](findings.md#shortest-repro-path) analysis has finished, usually some minutes after filing.

> [!TIP]
> Not a bug? Add the label `rover:intended`. Rover stores the finding as a known limit and won't report it again. Closing the issue without that label marks the finding `finished`.

## Example

A sample issue for a task-tracker app (shortened):

````markdown
**Saving a task with an empty title shows a raw "{title}" placeholder on Tasks › New task.**

| | |
|---|---|
| Severity | S3: wrong but usable |
| Screen | Tasks › New task |
| Reproduced | 3 / 3 on a fresh app |
| Found | run #14 · persona "Impatient power user" · 2026-11-20 |
| Build | `sample-app 1.4.2` |

### Steps to reproduce
1. Sign in with `‹secret›`
2. Click **New task**
3. Click **Save** with an empty title

### Expected
A readable validation message such as "Title is required".

### Actual
The message under the Title field reads "{title} is required".

![After: …](https://github.com/<OWNER>/<REPO>/raw/<SHA>/rover/<FINDING_ID>/symptom.png)

<details>
<summary><b>Evidence</b>: all screenshots and checks</summary>

**[Full repro as PDF](https://github.com/<OWNER>/<REPO>/raw/<SHA>/rover/<FINDING_ID>/repro.pdf)**: a cover and one page per step, with its screenshot

| Step | Screenshot | What Rover saw |
|---|---|---|
| 1 | ![](…/steps/01.png) | Tasks |
| 3 | ![](…/steps/03.png) | Tasks › New task (symptom) |

**Checks**
- Vision check: "Does the dialog show "{title} is required"?" → **yes** (3/3)
- Act check: the trigger landed on its target (verified by screen_change)
- Duplicates: none

</details>

<details>
<summary><b>For agents</b>: replay, trace and environment</summary>

**Replay** (Rover replay format):
```yaml
start: fresh
viewport: 1280x720
steps:
  - input: { target: "Email field", text: "‹secret›" }
  - tap: { target: "New task button" }
  - tap: { target: "Save button" }
expect_symptom: "Does the dialog show \"{title} is required\"?"
```

**Sub-steps** (Midscene, pixel coordinates at 1280×720):
| # | Action | Target | Point | Result |
|---|---|---|---|---|
| 2.1 | Tap | New task button | (300, 90) | screen → Tasks › New task |
| 3.1 | Tap | Save button | (500, 100) | screen → Tasks › New task, symptom |

**Environment**
| | |
|---|---|
| App start | fresh, seed `seed-1` |
| Clock | frozen 2026-01-15 |
| Viewport / scale | 1280×720 / 1 |
| Locale | en-US |
| Vision model | Qwen/Qwen3-VL-8B-Instruct-FP8 |

**Ids**: finding `fnd_…` · run `run_…` · job `job_…` · dedupe key `8fd4e340dcb4b6ff` · evidence `rover-evidence@0123abcd4567`

</details>

---
<sub>Filed by Rover QA. Not a bug? Add the label `rover:intended` and Rover won't report it again.</sub>
````

## Steps to reproduce

**Steps to reproduce** shows the shortest path that reproduced the bug on every replay. Until the analysis finds one, it shows the recorded path without the steps that changed nothing.

| Analysis result | Steps to reproduce | Line under the steps |
|---|---|---|
| Not finished | The recorded path | none |
| A verified shorter path | The short path; setup steps end with _(setup)_ | `_Shortest path, reproduced on every replay (Recorded cause: …): 4 steps instead of 6._` |
| A path that reproduced only sometimes | The recorded path | `_A 4 steps path (…) reproduced only on some replays; …_` |
| Cause not found | The recorded path | `_Cause not found: Rover could not shorten this path, …_` |
| Nothing shorter than the recorded path | The recorded path | `_Repro layer: …. No shorter path than the one above._` |

When the steps are the direct path, **Full path (N steps)** lists everything Rover did up to the trigger, collapsed:

```markdown
<details>
<summary><b>Full path (6 steps)</b>: everything Rover did up to the trigger</summary>

1. Sign in with **‹secret›**
2. Open **Projects**
3. Click **Board** in the sidebar
4. Type **report** into the search box _(cause, verified: an active search keeps the deleted task)_
5. Click **Tasks** in the sidebar
6. Delete the first task _(trigger, verified)_

</details>
```

The replay YAML, the step screenshots and the repro PDF follow the steps to reproduce. Snapshot: `packages/control/test/__snapshots__/issue-body-short-path.md`.

## When Rover updates an issue

Rover never opens a second issue for the same finding. When the analysis of a filed finding finishes:

| Result | What changes on the issue |
|---|---|
| A verified shorter path | The body is rebuilt in the same format, with a new evidence commit. The note added when filing stays. One comment says the steps changed. The `rover:repro-*` label is set. |
| Anything else | Only the `rover:repro-*` label (and `rover:flaky` for a partial result). The body stays. |

Labels people added stay. An older `rover:repro-*` label is replaced.

> [!WARNING]
> A rebuilt body replaces edits made to the issue body by hand, except the filing note. Write comments instead of editing the body.

## Repro PDF

The evidence commit also holds `rover/<FINDING_ID>/repro.pdf`, the same file as **Download all as PDF** on the finding in the dashboard. Its pages: [findings.md](findings.md#download-the-repro-as-pdf).

Built by `packages/shared/src/repro-pdf.ts` (control runs it; the dashboard runs the same builder in fixture mode). If it can't be built, the issue is filed without the link.

## Replay YAML

| Step | Meaning |
|---|---|
| `tap: { target: "…" }` | Click the element the target describes (also `double_tap`, `right_tap`, `hover`) |
| `input: { target: "…", text: "…" }` | Type into a field; credentials are `‹secret›` |
| `key: "Enter"` | Press a key |
| `scroll: { direction: down }` | Scroll |
| `drag: { from: "…", to: "…" }` | Drag and drop |
| `act: "…"` | A step Rover only knows as an instruction |
| `expect_symptom: "…"` | The yes/no question that confirms the bug |

The exact actions (pixel points, typed text as `{{cred:<NAME>}}` references) are in `replay.json` on the evidence branch.

## Check it works

```bash
pnpm --filter @roverqa/control exec vitest run test/findings-unit.test.ts
```
The snapshot tests pass. After a change to the format, update the snapshots with `-u` and review the diff of `issue-body.md` and `issue-body-short-path.md`.

## Troubleshooting

| Problem | Fix |
|---|---|
| Images don't show in the issue | The evidence branch must be in the same repo, and the viewer needs read access to it |
| No **Full repro as PDF** link | Building the PDF failed, so the issue was filed without it. Control's log has the reason |
| Screen shows `unknown` | The finding has no screen id; name the screen in the dashboard map |
| `Found` has no run number | The finding came from a repro-only job; that's expected |
| The issue's run number differs from the dashboard's | It shouldn't: both count the project's runs by creation time. Reload the dashboard. |
| A label is missing | Rover creates labels on first use; the token needs **Issues** write access |
| No `rover:repro-*` label yet | The shortest-path analysis is still running, or the finding was filed before it existed: **Analyse N older findings** on **Findings** |
| **Checks** says `Duplicates: <COUNT> more reports of the same bug` | Rover saw the same bug `<COUNT>` more times; those reports were merged into this finding; **Reproduced** counts every sighting (`seen <TOTAL>×`) |
| The issue says `Shortened to fit GitHub's size limit` | The finding's text was too long for one issue. The full text, every step and the replay are in the linked `report.md` and in the repro PDF |
| Filing fails: `The issue text is too long for a GitHub issue` | The filing note makes the issue too long: shorten it to the length the message names, then file again. Without a note, the message says to download the repro PDF from the finding and file the issue by hand |
| The steps changed after filing | Rover found a shorter verified path; the comment on the issue says so, and the full path is under **Full path** |
