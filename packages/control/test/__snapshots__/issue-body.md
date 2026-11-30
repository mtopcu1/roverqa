**Saving a task with an empty title shows a raw "{title}" placeholder on Tasks › New task.**

| | |
|---|---|
| Severity | S3: wrong but usable |
| Screen | Tasks › New task |
| Reproduced | 1 / 1 on a fresh app · seen 3× |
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

![After: Does the dialog show the text "{title} is required" with literal curly braces?](https://github.com/example-org/sample-app/raw/0123abcd/rover/fnd_tb0001/symptom.png)

<details>
<summary><b>Evidence</b>: all screenshots and checks</summary>

**[Full repro as PDF](https://github.com/example-org/sample-app/raw/0123abcd/rover/fnd_tb0001/repro.pdf)**: a cover and one page per step, with its screenshot

| Step | Screenshot | What Rover saw |
|---|---|---|
| 1 | ![](https://github.com/example-org/sample-app/raw/0123abcd/rover/fnd_tb0001/steps/01.png) | Tasks |
| 2 | ![](https://github.com/example-org/sample-app/raw/0123abcd/rover/fnd_tb0001/steps/02.png) | Tasks › New task |
| 3 | ![](https://github.com/example-org/sample-app/raw/0123abcd/rover/fnd_tb0001/steps/03.png) | Tasks › New task (symptom) |

| Before the trigger | After |
|---|---|
| ![](https://github.com/example-org/sample-app/raw/0123abcd/rover/fnd_tb0001/symptom-before.png) | ![](https://github.com/example-org/sample-app/raw/0123abcd/rover/fnd_tb0001/symptom.png) |

**Checks**
- Vision check (before vs after): "Does the dialog show the text "{title} is required" with literal curly braces?" → **yes** (1/1)
- Act check: no act before the symptom (seen on the screen as it was)
- Duplicates: 2 more reports of the same bug, merged into this one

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
expect_symptom: "Does the dialog show the text \"{title} is required\" with literal curly braces?"
```

**Sub-steps** (Midscene, pixel coordinates at 1280×720):
| # | Action | Target | Point | Result |
|---|---|---|---|---|
| 1.1 | Input | Email field | (640, 300) | screen → Tasks |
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

**Ids**: finding `fnd_tb0001` · run `run_tb0014` · job `job_tb0014a` · dedupe key `8fd4e340dcb4b6ff` · evidence `rover-evidence@0123abcd`

</details>

---
<sub>Filed by Rover QA. Not a bug? Add the label `rover:intended` and Rover won't report it again.</sub>
