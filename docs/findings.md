# Findings: from suspect to GitHub issue

How Rover turns "this looks broken" into a confirmed GitHub issue with evidence, and how to set it up for your project. For people running Rover against their own app.

## How it works

```mermaid
flowchart LR
  Brain -- report_suspect --> Gate{Gate:<br/>act verified +<br/>symptom seen?}
  Gate -- no --> RG[rejected_at_gate]
  Gate -- yes --> KL{Known limit?}
  KL -- yes --> K[known_limit]
  KL -- no --> D1{Same as a confirmed bug?}
  D1 -- yes --> Dup[duplicate<br/>occurrences +1]
  D1 -- no --> Repro[Repro job:<br/>3 attempts on a fresh app]
  Repro -- "≥ 2/3" --> D2{Duplicate?}
  Repro -- "1/3" --> F[flaky]
  Repro -- "0/3" --> NR[not_reproduced]
  D2 -- yes --> Dup
  D2 -- no --> C[confirmed]
  C -- "File issue / auto-file" --> Filed[filed:<br/>evidence branch + issue]
  Filed -- "label rover:intended" --> K
  Filed -- "closed without the label" --> Fin[finished]
```

1. **Gate.** The agent asks the vision model one yes/no question about the symptom (on a crop around the element it acted on), and attaches whether its last action really did what it meant to. A missed click never becomes a suspect.
2. **Repro job.** Control queues a job that replays the recorded steps (exact clicks and typed text) on a fresh app, resetting the app before each attempt. The symptom question is asked again at the end of every attempt, and once more on the same crop of the screen before the trigger: a symptom that was already there counts as `unclear`, not reproduced. Drags replay as mouse down → move → up between the recorded points.
3. **Dedupe.** Same screen and same symptom, or a close embedding of screen + symptom + intent, means the same bug: the report links to the original and its occurrence count goes up.
4. **Issue.** Evidence goes to an evidence branch in your repo; the issue links to it with `raw/<commit-sha>/<path>` image links, which render in private repos for members. The steps in the issue are trimmed to the ones that change state (typing, keys, drags, clicks that changed the screen, and the trigger); `replay.json` keeps every step. The layout is in [issue-format.md](issue-format.md).
5. **Issue sync.** Every 10 minutes, and when you open **Findings** in the dashboard, Rover reads the labels and state of its open issues. A human adds `rover:intended` → the finding becomes `known_limit` and its title joins the project's `known_limits`, so Rover stops reporting it. Closed without the label → `finished`.

> [!NOTE]
> Replay runs without the brain. If the screen after a step no longer matches the recording, the attempt is redone with AI-located steps from that point; if that breaks too, a short brain-guided attempt follows the reported steps.

## Before you start

- A GitHub repo for issues (it can be the app's own repo or a separate one).
- A fine-grained token for that repo with **Contents: read and write** and **Issues: read and write**.
- Optional: an app endpoint that resets the app to its seeded data.

## Steps

1. Give control the token (on the control host, in the shell or compose env file):

   ```bash
   export GITHUB_TOKEN=<GITHUB_TOKEN>
   ```
   - `<GITHUB_TOKEN>`: the fine-grained token above. Use `secret:<NAME>` in the project config instead once the token is in the secret store.

2. Add the GitHub target, reset hook and known limits to the project (bash with `jq`, any machine that can reach control). Read the project, change it and write it back whole:

   ```bash
   curl -s "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>" -H "authorization: Bearer <API_TOKEN>" \
     | jq 'del(.id, .created_at)
           | .github = {repo: "<OWNER>/<REPO>", evidence_branch: "rover-evidence", labels: ["rover"], token_ref: "env:GITHUB_TOKEN", auto_file: false}
           | .target.reset_url = "<RESET_URL>"
           | .known_limits = ["<KNOWN_LIMIT>"]' \
     | curl -s -X PATCH "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>" \
         -H "authorization: Bearer <API_TOKEN>" -H 'content-type: application/json' -d @- | jq '.github, .target.reset_url'
   ```
   - `<CONTROL_URL>`, `<API_TOKEN>`, `<PROJECT_ID>`: your control, an API token, the project.
   - `<OWNER>/<REPO>`: where issues and the evidence branch go.
   - `<RESET_URL>`: called with POST (GET if POST gives 405) before each repro attempt; drop that line if every agent container starts the app fresh anyway.
   - `<KNOWN_LIMIT>`: a by-design limit in plain words, e.g. "Exports are disabled in the demo build". Matching suspects close as `known_limit`.

   > [!WARNING]
   > Send the whole project back. A partial PATCH body resets fields it leaves out (personas, pinning) to their defaults.

3. File a confirmed finding from the dashboard (**Findings → File issue**), or set `"auto_file": true` to file every confirmed finding automatically.

## Check it works

```bash
curl -s "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>/findings?status=filed" -H "authorization: Bearer <API_TOKEN>" | jq '.items[].issue.url'
```

You should see the issue URLs. The issue body shows the steps, expected vs actual, the vision check and the screenshots.

## Troubleshooting

| Error | Fix |
|---|---|
| Finding stays `rejected_at_gate` | Read `gate.reason` on the finding. "not verified … missed click" means the agent's click didn't land; nothing to file. Use **Retry repro** to override the gate. |
| `503 GitHub token env:GITHUB_TOKEN is not set` | Set the variable in control's environment and restart control. |
| `GitHub 403` / `404 on /git/ref/...` | The token lacks **Contents** write access or can't see the repo. |
| Every attempt is `path_failed` | The app didn't start from the same state. Set `reset_url` (or `reset_command` for native apps) and pin the data seed and clock. |
| Repro attempts end `unclear` with "Already visible before the trigger" | The symptom was on screen before the last step, so that step didn't cause it. Check the earlier steps or the seed data. |
| Many `flaky` findings | The app isn't deterministic: check `pinning` (frozen clock, data seed) in the project config. |
| Labelled `rover:intended` but still `filed` | Sync runs every 10 min. Run it now: `POST /api/v1/projects/<PROJECT_ID>/findings/sync-issues`. The token needs **Issues** read access. |
| Duplicate issues for one bug | Lower `findings.dedupe_threshold` in settings (default 0.92). |

## Reference

| Setting | Where | Default | Meaning |
|---|---|---|---|
| `github.repo` | project | none | `owner/name` for issues and evidence |
| `github.evidence_branch` | project | `rover-evidence` | Branch with `rover/<finding_id>/…` evidence (created as an orphan branch) |
| `github.labels` | project | `["rover"]` | Labels on every issue; `severity:Sx`, `area:<area>` and `rover:flaky` are added (see [issue-format.md](issue-format.md)) |
| `github.token_ref` | project | `env:GITHUB_TOKEN` | `env:NAME` or `secret:NAME` |
| `github.auto_file` | project | `false` | File confirmed findings without the dashboard action |
| `target.reset_url` / `target.reset_command` | project | none | Fresh app between repro attempts |
| `known_limits` | project | `[]` | By-design limits; matching suspects close as `known_limit` |
| `findings.repro_attempts` | settings | 3 | Attempts per repro job |
| `findings.repro_confirm_min` | settings | 2 | Reproduced attempts needed to confirm |
| `findings.retry_unconfirmed_after_hours` | settings | 24 | Wait before retrying `flaky` / `not_reproduced` |
| `findings.drop_after_unconfirmed_attempts` | settings | 4 | Repro rounds before `dropped` |
| `findings.dedupe_threshold` | settings | 0.92 | Embedding cosine for the semantic dedupe rule |
| `findings.seen_again_throttle_hours` | settings | 24 | At most one "seen again" comment per issue in this window |
| `findings.known_limit_threshold` | settings | 0.9 | Embedding cosine for known-limit matches |

Evidence layout on the branch:

| Path | Content |
|---|---|
| `rover/<finding_id>/report.md` | The issue body ([issue-format.md](issue-format.md)) with relative image links |
| `rover/<finding_id>/replay.json` | The repro path in Rover's replay format (`roverqa-replay/1`), exact actions |
| `rover/<finding_id>/replay.yaml` | The short replay shown in the issue's "For agents" section |
| `rover/<finding_id>/symptom.png` | What the symptom check looked at (often a crop) |
| `rover/<finding_id>/symptom-before.png` | The same crop before the trigger, for before/after checks |
| `rover/<finding_id>/repro-<n>.png` | The check image of each reproduced attempt |
| `rover/<finding_id>/steps/<nn>.png` | The recorded screen after each repro step |
