---
reviewed: 2026-11-25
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
  D --> E["▸ Evidence (collapsed)<br/>repro PDF · step screenshots · checks"]
  E --> F["▸ For agents (collapsed)<br/>replay YAML · sub-steps · environment · ids"]
  F --> G["Footer: how to mark it intended"]
```

| Part | Content | Who reads it |
|---|---|---|
| Summary | One bold sentence: what goes wrong, and where | Everyone |
| Facts | Severity, Screen, Reproduced (`3 / 3 on a fresh app`), Found (`run #14 · persona "…" · date`), Build | Triage |
| Steps / Expected / Actual | Numbered steps with visible labels in **bold** and typed text as `code`, exactly as typed; short sentences | The developer fixing it |
| Key screenshot | The image the symptom check confirmed | Everyone |
| **Evidence** | **Full repro as PDF** link; a table Step · Screenshot · What Rover saw; before/after images; **Checks** (vision check with its answer and count, act check, duplicates) | A doubtful reviewer |
| **For agents** | Replay YAML, Midscene sub-steps with pixel points, environment table, ids line | Coding agents, Rover itself |

## Rules

| Rule | Why |
|---|---|
| The top part fits on one screen | Triage reads only this |
| No coordinates or ids above the fold | They mean nothing to a human; they live under **For agents** |
| "Probably: …" when Rover is unsure about a cause | Rover sees the screen, not the code |
| Screenshots link as `https://github.com/<OWNER>/<REPO>/raw/<SHA>/<PATH>` | Pinned to the evidence commit, so images never change |
| Credentials show as `‹secret›`, never their value or name | Issues are often public |
| Short sentences | Easier to scan |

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
| `rover` | Every Rover issue (the project's `github.labels`) |
| `severity:S1` … `severity:S4` | Always |
| `area:<area>` | The map area of the screen, lower-case with dashes (`area:tasks`) |
| `rover:flaky` | Reproduced only 1 of 3 times |
| `rover:intended` | Set by a **human**: the behaviour is by design |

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
- Duplicates: none (closest: #7, similarity 0.41)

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

## Repro PDF

The evidence commit also holds `rover/<FINDING_ID>/repro.pdf`, the same file as **Download all as PDF** on the finding in the dashboard ([findings.md](findings.md#download-the-repro-as-pdf)).

| Page | Content |
|---|---|
| Cover | Title, severity, status, area, screen, environment, run, date, link back to the finding, issue |
| One per step | Step text above its screenshot; the symptom page shows expected, actual, and before / after side by side |

Built by `packages/control/src/github/repro-pdf.ts`. If it can't be built, the issue is filed without the link.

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
The snapshot test passes. After a change to the format, update the snapshot with `-u` and review the diff of `issue-body.md`.

## Troubleshooting

| Problem | Fix |
|---|---|
| Images don't show in the issue | The evidence branch must be in the same repo, and the viewer needs read access to it |
| No **Full repro as PDF** link | Building the PDF failed, so the issue was filed without it. Control's log has the reason |
| Screen shows `unknown` | The finding has no screen id; name the screen in the dashboard map |
| `Found` has no run number | The finding came from a repro-only job; that's expected |
| A label is missing | Rover creates labels on first use; the token needs **Issues** write access |
