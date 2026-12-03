---
reviewed: 2026-12-03
---

# Findings and GitHub issues

How Rover turns "this looks broken" into a confirmed GitHub issue with evidence, how to connect your repo, and how to tell Rover something is by design. For people running Rover against their own app.

Deeper: [reference/findings.md](reference/findings.md) (state machine, gate, repro, dedupe, every setting, evidence layout). The issue itself: [issue-format.md](issue-format.md). GitHub access: [github.md](github.md).

How clean a repro is depends on where your app runs: **App at a URL**, **App next to Rover** or **App inside the agent** ([app modes](app-modes.md)).

## How it works

```mermaid
flowchart LR
  S["Agent reports<br/>a suspect"] --> G{"Gate: did the click land,<br/>is the symptom visible?"}
  G -- no --> X["rejected_at_gate"]
  G -- yes --> R["Repro: shortest path first,<br/>3 attempts each, fresh app"]
  R -- "seen ≥ 2 times, never not seen" --> C["confirmed"]
  R -- "seen and not seen" --> F["flaky"]
  R -- "not seen ≥ 2 times, never seen" --> N["not_reproduced"]
  R -- "too few reached the bug" --> U["inconclusive<br/>(retried)"]
  C -- "Create GitHub issue" --> I["GitHub issue<br/>+ evidence branch"]
  I -- "label rover:intended" --> K["known limit"]
  I -- "closed" --> D["finished"]
```

| Stage | What Rover does |
|---|---|
| Gate | Asks the vision model one yes/no question about the symptom, and checks the last click really did something. A missed click never becomes a finding. A click that gets no reaction at all is the exception ([below](#slow-response-and-no-reaction)). A bug reported a few steps late (after a scroll or a second look) is moved back to the step where it first showed. |
| Dedupe | Before any repro: the same trigger screen, the same kind of effect (symptom kind and trigger step) and the same symptom = the same bug. The bug is verified once; every report of it counts as an occurrence. The engine's leads are merged the same way: a lead of the same rule on the same screen as an open finding, or about the same symptom an agent reported, is another sighting of it. A merged finding stays in the list as **Merged into "X"**; **Unmerge** takes it out and verifies it on its own. |
| Repro | Tries the shortest path first, then longer ones, then the full recorded path, 3 attempts each on a reset app ([below](#shortest-repro-path)). A static symptom counts when it shows at the end of the path, even if it was already there before the last step. |
| Issue | Screenshots go to an evidence branch in your repo; the issue links them. Steps are trimmed to the ones that matter. |
| Inconclusive | No attempt got to the bug (a lost job, a broken path, the wrong screen, stuck at sign-in, no route). That says nothing about the bug: Rover shows the reason and tries again later. To act now, use **Re-run repro** or **Dismiss** on the finding. On the Map it is under **Not reproduced**. |
| Sync | Every 10 minutes, and when you open **Findings**, Rover reads its issues' labels and state. |

Open a filed finding, follow it to its GitHub issue:

<a href="images/demo-finding-to-issue.mp4"><img src="images/demo-finding-to-issue.gif" width="800" alt="Clip: a filed finding with its lifecycle, then the GitHub issue Rover filed for it"></a>

## How each repro attempt starts

### App at a URL

The agent calls the project's reset URL before each attempt. Without one, an attempt starts wherever the last attempt, another agent or a person left the app.

### App next to Rover

Same as **App at a URL**: the agent calls the reset URL on the app's service. All agents in the stack share that one app.

### App inside the agent

On [agent hosts](agent-hosts.md), the repro job runs in a fresh container with its own app. Its attempts share that container, so the agent calls a reset URL on `localhost` between them.

Set the reset URL: [add-your-app.md](add-your-app.md#set-up-the-project).

## Before you start

- A GitHub repo for issues (the app's own repo or a separate one).
- GitHub access to it, either:
  - **your own GitHub App** (recommended): **Settings → GitHub & issues → Connect GitHub**, see [github.md](github.md); or
  - a [fine-grained token](github.md#use-a-personal-access-token-instead) with **Contents** and **Issues: read and write**.

## Steps

1. **Connect the repo.** In **Settings → GitHub & issues**, the card **Issues · …** (followed by the project name), click **Connect a repo**, set the fields, then **Save**:

   | Field | Value |
   |---|---|
   | Repository (owner/name) | `<OWNER>/<REPO>`: where issues and the evidence branch go |
   | Personal token (used when no GitHub App is connected) | the secret `GITHUB_TOKEN` (prefilled) |
   | Evidence branch | `rover-evidence` (prefilled; created on first use, as an orphan branch). In an empty repo it becomes the first branch, with one `rover/README.md` commit |
   | Labels (comma separated) | Added to every issue, plus `severity:S1`…`S4` and `area:<area>`. The form prefills `rover-qa`; the API default is `rover` |

   **Turn filing off** in the same card turns filing off again: confirmed findings then stay in the dashboard.

2. **Give Rover access.** On the same page, click **Connect GitHub** and install the app on the repo ([github.md](github.md#steps)), or save a personal token under **Use a personal access token instead**. Then click **Send test issue**.

3. **File findings.** Open **Findings**, pick a `confirmed` one, **Create GitHub issue**. To file every confirmed finding automatically, set `auto_file` (bash):

   ```bash
   curl -s -X PATCH "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>" -H "authorization: Bearer <API_TOKEN>" -H 'content-type: application/json' -d '{"github": {"auto_file": true}}' | jq .github
   ```
   - `<CONTROL_URL>`, `<API_TOKEN>`: see [Get an API token](settings.md#get-an-api-token).
   - `<PROJECT_ID>`: the project id (`prj_…`).

   A run launched with **File confirmed bugs to GitHub** on or off follows that choice instead of `auto_file`.

## What you can do with a finding

Confirmed findings come first in **Findings**, with an accent border, and the page header counts them. A finding shows only the actions its status allows. Otherwise it says why, for example "Waiting for repro · attempt 2/3" or "Rejected at the gate: …".

| Status | Actions |
|---|---|
| `confirmed` | **Create GitHub issue**, **Find shortest path** (**Analyse again** once analysed) |
| `filed` | **Open issue #…** (the issue link also sits next to the status), **Find shortest path** / **Analyse again** |
| `suspect` | **Re-run repro**, **Known limit**, **Dismiss** |
| `repro_queued`, `reproduced` | **Dismiss** |
| `repro_running` | None: wait for the repro to end |
| `flaky`, `not_reproduced`, `inconclusive`, `unconfirmed`, `rejected_at_gate` | **Re-run repro**, **Dismiss** |
| `rejected`, `dropped`, `known_limit` | **Re-run repro** |
| `duplicate` | **Unmerge** |

The API (`POST /findings/{id}/actions`) allows the same actions, from the same table. Any other action answers `409`, with the statuses it needs.

**Dismiss** on a queued finding stops its verification: its queued repro jobs are cancelled, and late results are ignored.

**Create GitHub issue** opens a dialog with the result: **Issue created** with **Open issue**, or **Could not create the issue** with control's message, what to do, and **Retry**. Without a connected repository the button is off, with a link to the settings. **Download all as PDF** is always there.

## Look at the evidence

**Findings** lists the steps to reproduce top to bottom: number, action, expected / actual, and the screenshot as a large preview. On the symptom step, "before the trigger" and "after" sit side by side on wide screens and stack on narrow ones.

| To | Do |
|---|---|
| See a screenshot full size | Click it. The viewer opens at the fitted size; click or scroll up to zoom to 100 % |
| Step through | ← / → (or the arrows). The counter reads "Step 3 of 9 · attempt 2" |
| Close | Esc, **X**, or a click outside the image |
| Save one screenshot | The download icon on the preview or in the viewer: `finding-<id>-step-03.png` |
| Save everything | **Download all as PDF** |

The viewer is shared with other dashboard pages: [components/viewer](../packages/dashboard/src/components/viewer/README.md).

## Slow response and no reaction

After a click, Rover waits `settle_ms` (600 ms) and compares the screen with the one before. If nothing changed, it does not click again at once: it keeps checking every 250 ms, for up to `grace_ms` (3 s). These checks are local pixel diffs: no vision calls, and the frames stay in memory.

```mermaid
flowchart LR
  A["Click"] --> W{"Changed within<br/>grace_ms?"}
  W -- "yes, ≤ slow_response_ms" --> OK["No finding"]
  W -- "yes, later" --> S["Slow response<br/>(S4, rover:performance)"]
  W -- no --> C{"Second click on<br/>the same element"}
  C -- "screen changes" --> I["Ignores the first click<br/>(a bug, if the brain reports it)"]
  C -- "nothing" --> N["No reaction<br/>(rover:no-reaction, if the brain reports it)"]
  C -- "hit another element" --> M["Missed click: no finding"]
```

| Kind | Raised by | Confirmed when | Issue label |
|---|---|---|---|
| **Slow response** | Rover itself, from the measured time | The first change comes at or after `slow_response_ms` in at least 2 of 3 replays | `rover:performance` |
| **No reaction** | The brain, when the element should do something | Nothing changes within `grace_ms`, and the element looked visible and enabled before the click, in at least 2 of 3 replays | `rover:no-reaction` |
| **Ignores the first click** | The brain | The replay clicks once and waits `grace_ms`. When nothing changed, it finds the element again and clicks it a second time. Confirmed when the first click changed nothing and the second produced the expected result, in at least 2 of 3 replays | none extra |

Times count from the click itself. The agent watches the screen from the moment each real input reaches the page, while its browser driver is still busy (waiting for the page, checking the result). The first frame that changed is the response time, so a page that reacts in 300 ms reads as 300 ms even when the driver returns 10 s later.

Sometimes the browser can't report its inputs, or the change came from an earlier input of the same act. Then Rover times the change up to its first look after the act. That time is an upper bound: the change came somewhere before the look. It never raises a suspect on its own. The action fact marks it with `timestamps.first_look_at`.

The repro measures again. Each replay records its time, the second click's time, and the host load. The issue lists these times from discovery and from every replay, with the grace period and the limit.

"No change" is also what a misclick looks like: dead space, the wrong screen, or a disabled element. So a measurement counts only when the replay proves it hit the right thing:

- **Proof of the target**: the trigger's screen matched the recording before the click, and the element was found by its description. Without both, the replay is `inconclusive` ("misclick not ruled out"): it neither confirms nor counts as `not_reproduced`. A trigger replayed as an AI step has no such proof. A replay with no screenshot before the trigger can't be measured and breaks there.
- **Ignores the first click**: before the second click, the replay checks the element again. If it changed since the first click, there is no second click; the replay records "reacted after the grace period" (a slow response). A second click on a slow toggle would undo it, and a second submit would run twice. A vision check then compares the screen before the first click with the screen after the second: it must show the expected result.
- **No reaction**: a vision check on the screen before the click asks if the element is visible and looks enabled.
- **Disagreement**: when the measurement says "bug" and the vision check of the same replay says no, that replay is `inconclusive`. The verification stops there; more hypotheses would only repeat it. A replay where the element reacted normally is `not_reproduced`, and the layers go on.
- **Host load**: a reproduction measured on a busy host doesn't count (`findings.timing_max_host_load`, 1-minute load per CPU). It is `inconclusive` ("host busy") and is retried later.

Only the "ignores the first click" kind gets a second click in a replay.

The finding keeps three screenshots, each with its caption:

| Screenshot | Caption |
|---|---|
| Before the click | "Before the click" |
| After the wait | "After the click, waited 3000 ms: no change", or "First change after 1800 ms" |
| After the second click | "After the second click", or "After the second click: still no change" |

> [!NOTE]
> The gate looks at the screen at the end of the grace period, not at the 600 ms screenshot. A screenshot taken after the second click is never shown as the result of the first click; in the steps it reads "(after the second click)".

Change the wait and the limit: [settings.md](settings.md#set-the-grace-period-and-slow-response-limit).

## Shortest repro path

A recorded path holds everything the agent did, often 30 steps for a 3-step bug. Rover verifies a bug with the shortest path that shows it: that path is the repro, and it becomes the issue's **Steps to reproduce**. The full recorded path runs only when nothing shorter works.

```mermaid
flowchart LR
  S["suspect"] --> L1["1 Direct<br/>sign-in, map route, trigger"]
  L1 -- "not confirmed" --> L2["2 Recorded cause<br/>the brain picks causal steps"]
  L2 -- "not confirmed" --> L3["3 Inferred cause<br/>hypotheses with setup steps"]
  L3 -- "not confirmed" --> U["Full recorded path<br/>last safety net"]
  L1 & L2 & L3 & U -- "≥ 2 of 3" --> W["confirmed<br/>with this path"]
```

Rover tries the cheapest layer first and stops at the first one that confirms. The finding shows the winning layer as a badge, the short path, and the full recorded path below it:

<a href="images/demo-repro.mp4"><img src="images/demo-repro.gif" width="800" alt="Clip: a confirmed finding, its repro layer badge and direct path, then the full recorded path opened"></a>

| Badge | Layer | What the short path is |
|---|---|---|
| **Direct** | 1 | Sign-in, the map's route to the screen, the trigger. The bug needs no history. |
| **Recorded cause** | 2 | Up to 2 candidates: the recorded steps the brain picks as causes, map routes between them, the trigger. |
| **Inferred cause** | 3 | A hypothesis with setup steps (a wait, a reload, a scroll) and its cause in one line, e.g. "needed: 60 s wait before the click". At most 3 hypotheses (`findings.repro_layers.max_hypotheses`), never a time limit. |
| **Cause not found: full path shown** | none | Only the full recorded path reproduced it. |
| **Not analysed yet** | none | Confirmed before this feature existed, or the analysis stopped with an error. |

| Replay result | What happens |
|---|---|
| 3 of 3 | Confirmed and verified: this layer wins. |
| 2 of 3, the third did not get to the bug | Confirmed by this layer. |
| 2 or 1 of 3, another attempt got there and did not see it | The next layer. If nothing confirms, the finding is **flaky** with this path. |
| 1 of 3, the others did not get to the bug | The next layer. If nothing confirms: **confirmed** when 2 attempts over all paths saw the bug and none that got to it did not, else **inconclusive** (one attempt is not enough to say). |
| 0 of 3 | The next layer. If nothing confirms: **not reproduced** when at least 2 attempts got to the bug and did not see it, else **inconclusive**. |
| No attempt got to the bug | The next layer; if none does, **inconclusive** with the reason, retried later. Never "not reproduced". |
| The vision answer is not a clear yes or no | The attempt is **inconclusive** ("vision answer unclear"). Only a clear "no" counts as not seen. |

### Read it in the dashboard

| Where | What you see |
|---|---|
| **Findings** list | The layer badge and the [status line](#the-status-line) on every finding. Filters **Cause not found** and **Not analysed yet**, with counts. |
| A finding | The direct path, step by step. Under it, **Full path (N steps)**, collapsed: it marks the steps that matter (`verified` or `likely`, with the reason) and fades the rest. Without a direct path, the page says why: the status line, or **Cause not found**. |
| **Hypothesis log** | Every candidate tried, its layer, steps and replay result. **Export the project's log (JSON)** downloads the log of every finding. |
| **Map → Flows** | Findings first, one lane each: the direct path with its badge, **Full path (N steps)** collapsed under it. Lanes not analysed yet offer **Analyse**. Filter by status, layer and repo chips, or pick a finding ([map-views.md](reference/map-views.md#flows-tab)). |

### Analyse a finding again, or older findings

- One finding: **Find shortest path** (or **Analyse again**) on the finding. It runs in the background.
- Findings from before an upgrade show **Not analysed yet**, never **Cause not found**. Analyse them all from **Findings → Analyse N older findings**, or with the API (bash):

  ```bash
  curl -s -X POST "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>/findings/analyze-repro" -H "authorization: Bearer <API_TOKEN>" | jq
  ```
  - `<CONTROL_URL>`, `<API_TOKEN>`, `<PROJECT_ID>`: as above.

  The answer lists the findings it `started` and how many it `skipped` (already analysed or running). Their replays queue like any repro job, with the same caps.

Check it works: the finding's badge reads **Finding the shortest path**, then a layer. A filed issue gets a comment and its new steps ([issue-format.md](issue-format.md#when-rover-updates-an-issue)).

> [!NOTE]
> Layers 2 and 3 ask the brain, which runs on an agent. Each analysis is one brain call, recorded under **Usage**. Turn the analysis off with `findings.repro_layers.enabled` ([settings](reference/findings.md#settings)).

### Read the engine's verification

With an engine enabled, a finding shows how the engine verified it, right under its title.

| Part | What you see |
|---|---|
| **Verdict** | Reproduced, Flaky, Not reproduced or Inconclusive, with how many attempts on a fresh app showed the bug. **What the verdicts mean** explains all four. |
| **Cause** | The reason in plain words, the trigger step and, when one won, the cause hypothesis. **Details** shows the reason as stored. |
| **Strategies** | Each strategy in the order the engine tries them: **Used**, **Tried**, **Skipped**, or **Running** while it verifies. |
| **Attempts** | One row per fresh app copy: steps reached, result and host load. A busy host is flagged. |
| **Broken step** | Only when a step could not be done: which step, the strategies tried after it, and whether one got past it. |
| **Trigger: before and after** | The app right before and right after the trigger step. |

The engine's shortest steps are the direct path until a cause analysis finds one. The full path stays collapsed. On a phone, **Open issue** (or **Create GitHub issue**) and **Re-run repro** stay at the bottom of the screen.

Read the same data with the API (bash):

```bash
curl -s "<CONTROL_URL>/api/v1/findings/<FINDING_ID>/verification" -H "authorization: Bearer <API_TOKEN>" | jq '.state, .report.verdict'
```
- `<FINDING_ID>`: the finding's id, from its URL in the dashboard.

`state` is `none` when the engine did not verify the finding.

## Download the repro as PDF

Every finding has its repro as one PDF: handy to attach to a ticket, or to read offline. In the dashboard: **Download all as PDF** on the finding. The sample data (`--mode fixtures`) builds the same PDF in the browser.

| Page | Content |
|---|---|
| Cover | Title, severity, status, area, screen, environment, run, date, link back to the finding, issue |
| One per step | The direct path (else the recorded path): step text above its screenshot. The symptom page shows expected, actual, and before / after side by side |
| Appendix | **Full path (N steps)** as text, 10 steps a page, the steps that matter marked. Only when the pages before show a shorter path |

1. **Download it** (bash):

   ```bash
   curl -sf -o finding-<FINDING_ID>-repro.pdf "<CONTROL_URL>/api/v1/findings/<FINDING_ID>/repro.pdf" -H "authorization: Bearer <API_TOKEN>"
   ```
   - `<FINDING_ID>`: the finding id (`fnd_…`), shown in the dashboard URL `/findings/<FINDING_ID>`.

Control builds the PDF on request and keeps the newest 16 in memory, keyed by a hash of the evidence. The hash is also the `ETag`: the same evidence gives the same file. A filed issue links the same PDF (**Full repro as PDF**, inside **Evidence**).

## Follow the pipeline

Every finding goes through the same pipeline: triage, repro, the shortest-path layers, filing. **Queue** shows what runs now and what comes next; **Watch live** shows one repro as it happens.

<a href="images/demo-queue.mp4"><img src="images/demo-queue.gif" width="800" alt="Clip: the Queue page, repro jobs running now and the ones waiting, row by row"></a>

```mermaid
flowchart LR
  Q["Queued<br/>position 1…n"] -- "free agent" --> R["Running<br/>repro · layer · attempt"]
  R -- "attempt ends" --> C["Control<br/>verdict, next layer"]
  C -- "next layer" --> Q
  C -- "done" --> F["Confirmed · filed<br/>or dropped"]
```

### The status line

One line under every finding says where it is. The same text shows in **Findings**, on the finding, in **Map → Flows**, in **Queue** and in the **Watch live** header.

| Where the finding is | Status line, for example |
|---|---|
| Waiting in the queue | `Queued · position 4`, plus why when something holds it back, for example `Queued · position 1 · every host slot is busy; it starts when a job ends` |
| Waiting for an agent | `Repro · layer 1 · waiting for an agent` |
| On an agent | `Repro · layer 1 · attempt 2/3 · running on agent-1` |
| Brain picks causes | `Analysing · layer 2 · asking the brain` |
| Replaying a hypothesis | `Analysing · layer 3 · hypothesis 2/3 · attempt 1/3 · running on agent-1` |
| Control decides | `Checking duplicates`, `Filing` |
| Out of the pipeline | `Confirmed · direct path · layer 2, recorded cause`, `Filed · issue #12 · cause not found`, `Confirmed · direct path not computed yet` |
| No attempt reached the trigger | `Inconclusive: couldn't get past sign-in`. A warning, not a verdict: the finding is retried later. |
| A replay reached the trigger but couldn't decide | `Inconclusive: Replay of the full recorded path reached the step, but the rule check (r-dup) could not run on the replay screenshot`. When the engine gave its own reason, it follows after `the engine says:`. |

Verification reasons are shown in plain words, and strategies by name (`full_path` reads **Full recorded path**). On the finding, **Details** under the reason holds the line exactly as control stored it; quote that one in a bug report.

### Reorder the queue

1. **Open Queue** in the sidebar. **Running (N)** lists findings an agent works on now; **Queued (N)** lists the rest in the order agents take them; **Explore and discovery (N)** lists those jobs apart.
2. **Move a finding.** Use **↑** / **↓** to swap it with its neighbour, or **Run next** to put it first. The move shows at once; if control refuses it, the order goes back and the reason shows above the list.

   The same with the API (bash):

   ```bash
   curl -s -X POST "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>/findings/<FINDING_ID>/priority" -H "authorization: Bearer <API_TOKEN>" -H 'content-type: application/json' -d '{"position": "next"}' | jq '.findings[] | {finding_id, state, position}'
   ```
   - `<FINDING_ID>`: the finding to move (`fnd_…`).
   - `"position"`: `next`, `up`, `down`, `default` (back to normal priority), or a number from -1000 to 1000.

The finding keeps its priority: its later jobs (the next layer, a retry) queue at the same place.

> [!NOTE]
> Only queued findings move. A running one answers `409`; let its attempt end first.

### Watch a repro live

1. **Open Queue** and click **Watch live** on a running finding (running explore and discovery jobs have it too). The **Live feed** opens on its agent.

   Once the job's session is over, or its agent is no longer connected, the button says **Watch replay** and opens the session in the player on **Runs**. A finding's page has the same button. With no job running, it replays the session the finding was reported in.
2. **Read the header** above the screenshots:

   | Row | Shows |
   |---|---|
   | Title | The finding, linked to its page, and its status line |
   | Stage | `repro: layer 1 attempt 2/3`, `analysis: layer 3 hypothesis 2/3` |
   | Layer | The layer this job tries |
   | Hypothesis | Layer 2 and 3: which candidate, and what it claims |
   | Attempt | The attempt running now, of how many |
   | Replay | `step 2 of 3, expects "Tasks › List"` and what the agent does: resetting, signing in, replaying, checking |
   | Attempts | How each attempt of this job ended, and why |
   | Pipeline log | Control's steps for this finding: layer chosen, hypotheses made, verdicts |

The agent chips name the stage too (`agent-1 · Repro · layer 1`). The header updates live; the queue refreshes on every change and every 30 s.

Check it works: the API answers with what you see in **Queue** (bash):

```bash
curl -s "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>/pipeline" -H "authorization: Bearer <API_TOKEN>" | jq '.findings[] | {title, state, position, stage: .stage.kind}'
```

## Leads

With an engine enabled, Rover gets **leads**: things the engine noticed that may be bugs. **Leads** in the sidebar (right above **Findings**) is one inbox for all of them. Its count is the number of new leads; the **Findings** count is the open findings.

A lead is not a finding. Only a lead sent to verification becomes one, and from then on **Findings** shows it. Suspect leads go to verification on their own, up to the project's cap per screen and run. The rest wait in **New** for you, with every **App vs itself** lead.

| Layer | The engine noticed |
|---|---|
| **Ruleset** | A written rule was broken, for example text contrast below 4.5:1 |
| **App vs itself** | The app did something other than it usually does after the same action |
| **Intuition** | Something looks wrong, with no rule and no history: a judgement |

| Status | Meaning |
|---|---|
| **New** | Waiting for you |
| **At verification** | Sent to verification: a finding that is being reproduced |
| **Confirmed** / **Not confirmed** | What verification found |
| **Dismissed** | You dismissed it |

1. Open **Leads** in the sidebar. Pick a layer and a status with the chips, and sort by **Newest first** or **Most severe first**.
2. Click a row. Leads about the same thing are one row, with the number of observations.
3. Read the detail: the status path and the measured value against the rule's limit. Contrast leads show a gauge and the two colours. Below are **Expected** against **Observed**, the evidence frames, confidence, layer and element.
4. Click **Send to verification** to verify the newest observation like any suspect, or **Dismiss** to dismiss every observation in the row.

> [!NOTE]
> Old **Unusual behaviour** links (`/warnings`) open **Leads** on the **App vs itself** layer.

**Disable this rule for the project** shows on ruleset leads, switched off: it needs a ruleset setting that control doesn't have yet, and the switch says so.

### Leads as sent

**As sent**, next to **Inbox** at the top of **Leads**, lists every lead the way its checker sent it. The checker is the engine, or the checks built into Rover. Nothing is grouped or left out.

| You see | It means |
|---|---|
| **Warning** and `Not sure this is clickable` | The checker saw something odd but nobody knows what the element should do. It is not verified. |
| **Held back** and a reason | The checker sent the lead below its own limit, with its reason. It is not verified. |
| `Could not check:` and a reason | The check ran and could not say. The lead is open again, and the reason says why in plain words. For example, the replay did not reach the place where it was seen. |
| `Waiting for the checker:` and a reason | The check can't start yet, for example because a service is down. |
| **Seen again N times** | The same defect was seen at other moments. Open it to list them. |
| `Closed:` and a reason | Rover closed the lead, for example because the app was not healthy when it was seen. |

A run says who checks it: the run's page shows `checked by the engine` or `checked by the built-in checks`, and the **Runs** list shows it after the kind of run. A job that ended **blocked** says why under the run's title. **Assigned targets** on a run's page counts the targets the checker gave the agents: done, skipped by reason, and still open.

### Dismissals and the engine

Rover tells the engine about a dismissed **App vs itself** lead, so the engine never verifies it. A dismissed lead shows how that went:

| Shows | Meaning |
|---|---|
| `The engine has the dismissal` | Done. |
| `Dismissed here, not sent to the engine yet: …` | The engine doesn't take dismissals yet (an older engine), or is off. Rover sends it once the engine can take it. |
| `Dismissed here, but the engine didn't take it (N tries …): …` | The last try failed with that error. Rover tries again on its own, waiting longer each time (up to an hour). **Try again now** sends it at once. |

Check it works:

```bash
curl -s "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>/leads?status=new" -H "authorization: Bearer <API_TOKEN>" | jq '.groups[] | {layer, title, observations}'
curl -s -X POST "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>/leads/actions" -H "authorization: Bearer <API_TOKEN>" -H "content-type: application/json" -d '{"action":"promote","lead_ids":["<LEAD_ID>"]}' | jq '.items[] | {status, finding_id}'
```

- `<LEAD_ID>`: a `lead_id` from the first call's `.groups[].items[]`.

The first call lists the new leads. The second answers `"status": "at_verification"` and the finding it became.

### What the engine costs

The **Overview** has an **Engine cost** card for the last 7 days. It counts the bugs first confirmed in that time and shows each part's total and its share per confirmed bug:

| Part | Runs | Counted from |
|---|---|---|
| **Vision** | Through the configured API, paid per call | The usage records that have a cost (vision and embedder calls) |
| **Perception** | Locally on the engine's CPU | The engine's CPU time, when the engine offers the `usage` capability. Otherwise the card says why there is none |
| **Brain** | On your Claude plan, not paid per call | The brain's tokens in the usage records |

Under the parts, the card shows the leads the engine raised in those 7 days, per layer, with a link to **Leads**.

Check it works:

```bash
curl -s "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>/engine-cost?days=7" -H "authorization: Bearer <API_TOKEN>" | jq '{confirmed_bugs, api, perception, perception_reason, leads_by_layer}'
```

You see the same numbers as the card. `days` is 1 to 90.

## Not a bug? Mark it intended

On the GitHub issue, add the label **`rover:intended`**. At the next sync, Rover:

- stores the finding as a known limit (`known_limit`),
- adds the issue title to the project's **Known limits** (**Settings → Target app**),
- stops reporting it.

Closing an issue **without** that label marks the finding `finished` (fixed or dismissed).

> [!TIP]
> You can also add known limits up front in **Settings → Target app → Known limits**, one per line.

## Check it works

```bash
curl -s "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>/findings?status=filed" -H "authorization: Bearer <API_TOKEN>" | jq '.items[].issue.url'
```

You should see the issue URLs. **Settings → Health** shows the GitHub row `ok`, with the auth in use (`app …[bot]` or `personal token`), write access and issues on.

## Troubleshooting

| Error | Fix |
|---|---|
| Many **Slow response** findings | The app is slow everywhere, or the limit is low for it. Raise `timeouts.slow_response_ms` ([settings](settings.md#set-the-grace-period-and-slow-response-limit)). |
| A slow dialog was reported as "ignores the first click" | It opened after `grace_ms`. Raise `timeouts.grace_ms` above the slowest expected response. |
| Finding stays `rejected_at_gate` | Read the gate reason on the finding. "not verified … missed click" means the click didn't land: nothing to file. **Re-run repro** overrides the gate. |
| Confirmed finding says `Not filed: skipped: …` | Auto-filing was off for that run or project, or no repository is connected. The reason names which. Use **Create GitHub issue**, or turn on `auto_file` (above). |
| `503 no GitHub credentials for …`, or any `GitHub: …` message when filing | The message ends with the fix. Each one is in [github.md](github.md#troubleshooting). |
| Confirmed finding says `Not filed: filing failed (attempt N of 5): …` (history: `issue filing failed …`) | GitHub or the network failed while auto-filing. Rover retries after 10 min, then waits twice as long each time. After the 5th try, or when the note says `fix it`, fix the cause and press **Create GitHub issue**. |
| `409 … file_issue needs one of: confirmed` | Wait for the repro job, or use **Re-run repro**. |
| `409 … retry_repro needs one of: …` on a running repro | A repro that is running can't be restarted. Wait for it to end, then **Re-run repro**. |
| Attempts are `inconclusive`: "a typed value did not stick" | A date or time field didn't take the value Rover typed. The message shows what it reads and what was expected. Often the app rewrites the field, or the recorded text isn't a date. |
| Every attempt is `inconclusive` ("replay broke at step N") | The app didn't start from the same state. Set a reset ([add-your-app.md](add-your-app.md#set-up-the-project)) and pin clock and seed. |
| Finding stays `reproduced`, history says "confirmation step failed: …" | A step after the verification failed (often the embedder). Nothing is lost: the sweep runs it again every 10 minutes. Fix the cause the message names. |
| Finding is `inconclusive`: "verification lost: no repro job is running …" | Its repro job vanished (a crash or a manual cleanup). It is retried like any `inconclusive` finding, or press **Re-run repro** now. |
| Finding is `inconclusive`: "verification failed: handling the end of repro job … failed: …" | Control hit an error while handling the job's result; the error is in the note and in control's log. It is retried like any `inconclusive` finding. If it repeats, report it with that log line. |
| **Leads** stays empty | No engine is enabled, or it has seen too little of the app to know what it usually does. **Settings → Health** shows the engine row. |
| `503 the engine could not promote the warning: …` on **Send to verification** | The engine is unreachable; the message names the cause. The lead stays new: fix the engine and click **Send to verification** again. |
| A dismissed lead keeps saying `the engine didn't take it` | Check the **Engine** health row, then click **Try again now**. Until the engine has it, the dismissal still holds in Rover. |
| Control's log says `engine leads capped for a screen in a run` | The engine raised more leads on one screen in one run than the project verifies (**Settings → Agents & hosts → Engine leads verified per run and screen**, default 5). The rest are kept, not verified. Raise the number if you want them verified. |
| A lead sent to verification shows **unmapped** | Rover can't place it in a session yet (the note says why). It tries again every 10 s for 7 days. |
| Many `flaky` findings | The app isn't deterministic: pin the clock and data seed in **Settings → Target app**. |
| A finding stays **Not analysed yet** | It was confirmed before the upgrade, or the analysis stopped with an error. Click **Find shortest path**, or **Analyse N older findings**. |
| Analysis error `the brain did not answer within <N> s` | The agent's Claude CLI hung or was too slow. The agent stops it, and kills it 5 s later if it is still running. Check the CLI's login on that agent, then click **Find shortest path** again. |
| A finding stays **Finding the shortest path** | Its replay jobs wait for a free agent. **Runs** shows them as repro jobs. |
| `409 the repro cause analysis is turned off` | `findings.repro_layers.enabled` is `false`. Turn it on in the settings. |
| Many **Cause not found** findings | Usually a non-deterministic app: pin the clock and data seed. The hypothesis log shows what was tried. |
| Labelled `rover:intended` but still `filed` | Sync runs every 10 min (polling: no webhooks). Open **Findings** to sync now. The token needs **Issues** read access. |
| Duplicate issues for one bug | Lower `findings.dedupe_threshold` (default 0.92, see [reference](reference/findings.md#settings)). Findings on different screens or after different kinds of steps never merge. |
| An older finding is missing from the list | **Findings** loads 500 at a time and **Runs** 200. The line under the list says **Showing N of M**: click **Load more**. A link to a finding opens it even when it isn't loaded. The group counts cover the loaded findings only. A count that ends in **+** (for example **500+** open findings on the Overview) means more findings exist than were loaded. |
| **Finding not found** or **Run not found** | The link points to an id that doesn't exist in this project. Click **All findings** or **All runs**, and check the link. |
| Two different bugs merged | Open the merged finding and click **Unmerge**. It is verified on its own and never merged with that finding again. |
| `401` when downloading the PDF | The route needs the same login as the finding: a dashboard session or an API token. In the dashboard, the sign-in form comes back: sign in, then press **Download all as PDF** again. |
| **PDF failed:** next to **Download all as PDF** | Control couldn't build or send the PDF; the note gives its reason, and a `ref` to find in control's log. Press the button again; if it repeats, look the ref up: `docker compose -f deploy/docker-compose.yml logs control \| grep <REF>`. |
| A PDF page says "No screenshot for this step" | No screenshot was recorded for that step, or it is WebP (the PDF embeds PNG and JPEG only). |
| Queued with `no agent is connected and no host is online (see Hosts)` | Start a host or an agent: [agent-hosts.md](agent-hosts.md). Other reasons name their page. A usage cap: **Settings → Limits & usage caps**. Every instance in use: **App instances**. Every vision endpoint it may use at **Max parallel**: **Settings → Vision models**. |
| `409` when moving a finding in **Queue** | Only queued findings move. It started meanwhile, or it isn't in the queue any more. |
| A finding says **Direct path not computed yet** | The analysis hasn't finished, or never ran. Its status line says which; **Find shortest path** starts it. |
| **Watch live** is missing on a running finding | Control works on it (no agent), or its agent hasn't started yet: the status line says `waiting for an agent`. |
| **Find shortest path** is missing | Only `confirmed` and `filed` findings can be analysed, and not while an analysis runs. |

Problems with the issue itself: [issue-format.md](issue-format.md#troubleshooting). More: [troubleshooting.md](troubleshooting.md).
