**Saving a task with an empty title shows a raw "{title}" placeholder.**

| | |
|---|---|
| Severity | S3: wrong but usable |
| Screen | unknown |
| Reproduced | 1 / 1 on a fresh app |
| Found | 2026-11-20 |
| Build | unknown |

### Steps to reproduce
1. Sign in with **‹secret›**
2. Click **Board** in the sidebar
3. Type `report` into the search box
4. Delete the first task

_Shortest path, reproduced on every replay (Recorded cause: an active search keeps the deleted task): 4 steps instead of 6._

### Expected
A readable validation message such as "Title is required".

### Actual
The message under the Title field reads "{title} is required".

<details>
<summary><b>Full path (6 steps)</b>: everything Rover did up to the trigger</summary>

1. Sign in with **‹secret›**
2. Open **Projects**
3. Click **Board** in the sidebar
4. Type `report` into the search box _(cause, verified: an active search keeps the deleted task)_
5. Click **Tasks** in the sidebar
6. Delete the first task _(trigger, verified)_

</details>

<details>
<summary><b>Evidence</b>: all screenshots and checks</summary>

**Checks**
- Vision check (before vs after): "Does the dialog show the text "{title} is required" with literal curly braces?" → **yes** (1/1)
- Act check: no act before the symptom (seen on the screen as it was)
- Duplicates: none

</details>

<details>
<summary><b>For agents</b>: replay, trace and environment</summary>

**Replay** (Rover replay format):
```yaml
start: fresh
viewport: 1280x720
steps:
  - act: "sign in with \"‹secret›\""
  - act: "click \"Board\" in the sidebar"
  - act: "type \"report\" into the search box"
  - act: "delete the first task"
expect_symptom: "Does the dialog show the text \"{title} is required\" with literal curly braces?"
```

**Ids**: finding `fnd_tb0001` · dedupe key `8fd4e340dcb4b6ff` · evidence `rover-evidence@0123abcd`

</details>

---
<sub>Filed by Rover QA. Not a bug? Add the label `rover:intended` and Rover won't report it again.</sub>
