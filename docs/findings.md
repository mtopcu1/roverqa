---
reviewed: 2026-11-25
---

# Findings and GitHub issues

How Rover turns "this looks broken" into a confirmed GitHub issue with evidence, how to connect your repo, and how to tell Rover something is by design. For people running Rover against their own app.

Deeper: [reference/findings.md](reference/findings.md) (state machine, gate, repro, dedupe, every setting, evidence layout). The issue itself: [issue-format.md](issue-format.md). GitHub access: [github.md](github.md).

## How it works

```mermaid
flowchart LR
  S["Agent reports<br/>a suspect"] --> G{"Gate: did the click land,<br/>is the symptom visible?"}
  G -- no --> X["rejected_at_gate"]
  G -- yes --> R["Repro: 3 attempts<br/>on a fresh app"]
  R -- "≥ 2 of 3" --> C["confirmed"]
  R -- "1 of 3" --> F["flaky"]
  R -- "0 of 3" --> N["not_reproduced"]
  C -- "File issue" --> I["GitHub issue<br/>+ evidence branch"]
  I -- "label rover:intended" --> K["known limit"]
  I -- "closed" --> D["finished"]
```

| Stage | What Rover does |
|---|---|
| Gate | Asks the vision model one yes/no question about the symptom, and checks the last click really did something. A missed click never becomes a finding. |
| Repro | Replays the recorded steps on a fresh app, 3 times. A symptom that was already visible before the last step doesn't count. |
| Dedupe | Same screen and same symptom = same bug. The duplicate links to the original and raises its count. |
| Issue | Screenshots go to an evidence branch in your repo; the issue links them. Steps are trimmed to the ones that matter. |
| Sync | Every 10 minutes, and when you open **Findings**, Rover reads its issues' labels and state. |

<img src="images/findings.png" width="800" alt="Findings page: a confirmed finding with its three repro attempts and the GitHub issue it became">

Clip: [from finding to issue](images/demo-finding-to-issue.mp4).

## Before you start

- A GitHub repo for issues (the app's own repo or a separate one).
- GitHub access to it, either:
  - **your own GitHub App** (recommended): **Settings → GitHub & issues → Connect GitHub**, see [github.md](github.md); or
  - a [fine-grained token](github.md#use-a-personal-access-token-instead) with **Contents** and **Issues: read and write**.

## Steps

1. **Connect the repo.** In **Settings → GitHub & issues → Issues**, turn it on, then set:

   | Field | Value |
   |---|---|
   | Repo | `<OWNER>/<REPO>`: where issues and the evidence branch go |
   | Personal token | the secret `GITHUB_TOKEN` (prefilled). Used only when no GitHub App is connected |
   | Labels | Added to every issue, plus `severity:S1`…`S4` and `area:<area>`. The form prefills `rover-qa`; the API default is `rover` |
   | Evidence branch | `rover-evidence` (created on first use, as an orphan branch). In an empty repo it becomes the first branch, with one `rover/README.md` commit |

2. **Give Rover access.** On the same page, click **Connect GitHub** and install the app on the repo ([github.md](github.md#steps)), or save a personal token under **Use a personal access token instead**. Then click **Send test issue**.

3. **File findings.** Open **Findings**, pick a `confirmed` one, **File issue**. To file every confirmed finding automatically, set `auto_file` (bash):

   ```bash
   curl -s -X PATCH "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>" -H "authorization: Bearer <API_TOKEN>" -H 'content-type: application/json' -d '{"github": {"auto_file": true}}' | jq .github
   ```
   - `<CONTROL_URL>`, `<API_TOKEN>`: see [Get an API token](settings.md#get-an-api-token).
   - `<PROJECT_ID>`: the project id (`prj_…`).

## What you can do with a finding

Confirmed findings come first in **Findings**, with an accent border, and the page header counts them. A finding shows only the actions its status allows. Otherwise it says why, for example "Waiting for repro · attempt 2/3" or "Rejected at the gate: …".

| Status | Actions |
|---|---|
| `confirmed` | **Create GitHub issue** |
| `filed` | **Open issue #…** (the issue link also sits next to the status) |
| `suspect` | **Re-run repro**, **Known limit**, **Dismiss** |
| `repro_queued` | **Dismiss** |
| `flaky`, `not_reproduced`, `rejected_at_gate` | **Re-run repro**, **Dismiss** |
| `rejected`, `dropped`, `known_limit` | **Re-run repro** |

**Download all as PDF** is always there. If filing fails, the message above the buttons says what GitHub refused and what to do.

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

## Shortest repro path

Once a finding is confirmed, Rover looks for the shortest path that still reproduces it, in layers. The winning layer is a badge on the finding, in the **Findings** list and on its lane in **Map → Flows**.

| Badge | Means |
|---|---|
| **Direct** | Needs no history: the shortest route to the screen plus the trigger reproduce it |
| **Recorded cause** | Some recorded steps create the state the bug needs. The short path keeps only those |
| **Inferred cause** | The cause isn't a recorded step (a wait, click speed, a scroll, a reload). A tested hypothesis reproduced it; it shows next to the badge |
| **Cause not found: full path shown** | Nothing shorter reproduced. The strongest look (warning colour). Look at it by hand |
| **Not analysed yet** | Confirmed before the analysis existed, or it is turned off. Never shown as "cause not found" |
| **Finding the shortest path** | The analysis is still replaying candidates |

A layer badge also says **✓ verified** (the short path passed the full replay), **likely** (picked, not proven yet) or **flaky** (it reproduced only part of the time).

On the finding, **Steps to reproduce** shows the analysis:

| Element | What it does |
|---|---|
| **Short N** / **Full M** | Switches between the short path and everything Rover did up to the trigger. In the full path, steps not needed for the bug are faded |
| `✓ verified` / `likely` on a step | The step is a cause, a setup step or the trigger, with the reason |
| **Hypothesis log** | Collapsed. Every candidate tried and its replay result. **Export the project's log (JSON)** saves `repro-log-<PROJECT_ID>.json` |
| **Find shortest path** / **Analyse again** | Runs the analysis in the background. Confirmed or filed findings only |

Next to the status groups, **Cause not found** and **Not analysed yet** filter the list, each with its own count. **Analyse N older findings** starts the analysis for every finding that hasn't had one.

In **Map → Flows**, each finding's lane shows the same short path with its badge, the full journey faded behind it. Lanes not analysed yet offer **Analyse** ([map-views.md](reference/map-views.md#flows-tab)).

## Download the repro as PDF

Every finding has its repro as one PDF: handy to attach to a ticket, or to read offline. In the dashboard: **Download all as PDF** on the finding.

| Page | Content |
|---|---|
| Cover | Title, severity, status, area, screen, environment, run, date, link back to the finding, issue |
| One per step | Step text above its screenshot. The symptom page shows expected, actual, and before / after side by side |

1. **Download it** (bash):

   ```bash
   curl -sf -o finding-<FINDING_ID>-repro.pdf "<CONTROL_URL>/api/v1/findings/<FINDING_ID>/repro.pdf" -H "authorization: Bearer <API_TOKEN>"
   ```
   - `<FINDING_ID>`: the finding id (`fnd_…`), shown in the dashboard URL `/findings/<FINDING_ID>`.

Control builds the PDF on request and keeps the newest 16 in memory, keyed by a hash of the evidence. The hash is also the `ETag`: the same evidence gives the same file. A filed issue links the same PDF (**Full repro as PDF**, inside **Evidence**).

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
| Finding stays `rejected_at_gate` | Read the gate reason on the finding. "not verified … missed click" means the click didn't land: nothing to file. **Retry repro** overrides the gate. |
| `503 no GitHub credentials for …` | No GitHub App connected and no token. **Connect GitHub**, or save a token ([github.md](github.md)). |
| "… is not installed on `<OWNER>/<REPO>`" | The GitHub App isn't installed on that repo. Add the repo to the installation ([github.md](github.md#troubleshooting)). |
| `GitHub: the token for <OWNER>/<REPO> was rejected (401 …)` | The token expired or the app was removed. **Connect GitHub** again, or save a new token. |
| `GitHub: no permission on <OWNER>/<REPO> … (403 …)` | The token or app lacks **Contents** and **Issues** write access. Grant both, then retry. |
| `GitHub: no access to <OWNER>/<REPO> (404 …)` | Wrong repo name, or the app isn't installed on it. Fix the repo in **Settings**, or add it to the installation. |
| `GitHub: the repository <OWNER>/<REPO> is empty (409)` | GitHub refused Rover's first commit. Push any commit to the repo, then **Create GitHub issue** again. |
| `GitHub: <OWNER>/<REPO> rejected the request … (422 …)` | GitHub's message says which field. Often a label name or the repo has issues turned off. |
| `409 … only confirmed findings can be filed` | Wait for the repro job, or use **Retry repro**. |
| Every attempt is `path_failed` | The app didn't start from the same state. Set a reset ([add-your-app.md](add-your-app.md#steps)) and pin clock and seed. |
| Attempts end `unclear`: "Already visible before the trigger" | The symptom was on screen before the last step, so that step didn't cause it. |
| Many `flaky` findings | The app isn't deterministic: pin the clock and data seed in **Settings → Target app**. |
| Labelled `rover:intended` but still `filed` | Sync runs every 10 min (polling: no webhooks). Open **Findings** to sync now. The token needs **Issues** read access. |
| Duplicate issues for one bug | Lower `findings.dedupe_threshold` (default 0.92, see [reference](reference/findings.md#settings)). |
| Images don't show in the issue | The evidence branch must be in the same repo, and the viewer needs read access. |
| `401` when downloading the PDF | The route needs the same login as the finding: a dashboard session or an API token. |
| A PDF page says "No screenshot for this step" | No screenshot was recorded for that step, or it is WebP (the PDF embeds PNG and JPEG only). |
| Issue has no **Full repro as PDF** link | Building the PDF failed, so the issue was filed without it. Control's log has the reason. |
| **Find shortest path** is missing | Only `confirmed` and `filed` findings can be analysed, and not while an analysis runs. |
| A finding stays on **Cause not found** | No shorter path reproduced it in replays. Use the full path, and read the hypothesis log for what was tried. |

More: [troubleshooting.md](troubleshooting.md).
