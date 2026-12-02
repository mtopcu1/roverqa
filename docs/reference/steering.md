# Steering (control side)

Reference for people tuning exploration, contributors and coding agents. How control decides where agents explore next. Code grounds the data, Claude judges inside a target: control assigns each discovery agent one target per step, and Claude executes it (how is its own call: values to type, the follow-up the reason names) or skips it with a concrete reason. The agent side of the loop is in [exploration.md](exploration.md).

```mermaid
flowchart LR
  D["describe v2<br/>elements + confidence"] --> C["element candidates<br/>per screen"]
  O["element.outcome<br/>exit / local / inert / dead"] --> C
  C --> F[frontier scoring]
  F --> S["steer.assign<br/>one target + reason"]
  S --> P["executed, or steer.skip<br/>with a reason"]
  P --> S
  S --> L["target claim<br/>lease, renewed"]
  S --> R["memory.route<br/>replayable path"]
```

Code: `packages/control/src/steering/`. Decisions S1–S7 in [decisions.md](decisions.md#steering-m1-w2).

## Score

| Score part | Effect |
|---|---|
| Untried element, by type | Links, tabs, rows and menu items rank first; inputs and toggles last (the arrival checklist covers them) |
| Interactivity confidence | high > medium > low; medium/low are offered as `hover` checks first |
| Few visits to the screen | `0.6 / (1 + visits)` |
| Changed in this build, persona fit, seed-map hint | Bonus each |
| Same control elsewhere | A nav link known to lead to X ranks down; a control that did nothing on a sibling screen ranks down; one that opened a screen elsewhere ranks up |
| Distance | A step down per hop from the current screen |
| Claimed by another agent | The exact target is never offered; a claimed area ranks down |

The weights were tuned on a synthetic-app simulation (`packages/control/test/steering-sim.test.ts`): steering reached 61 % of 57 screens in 150 steps vs 40 % for random clicks. The simulation is the regression guard for the weights.

## Hard limits

| Rule | Default | Where |
|---|---|---|
| One target per step: the open assignment is answered again until it is executed or skipped; a job is never assigned a target it already had | always | `Steering.assign` |
| Diversity brake: an area above this share of the agent's steps is not assigned | 25 % after 20 steps | `DEFAULT_FRONTIER.brake_share`, `brake_min_steps` |
| Area names: "Task" and "Tasks" (case, plural "s") count as one area for the brake and the run metrics | always | `areaKey`, `mergeAreas` |
| Missions are never assigned targets: the mission decides where the agent goes | mission jobs | `Steering.assign` |
| Randomness: the chance that a target is drawn at random instead of ranked (one random target in the assignment stream) | the run's discovery `randomness` (default 20 %) | `DiscoveryMode.randomness` |
| In the agent: an act that neither executes the assignment nor is the one follow-up an executed target leaves is refused (Rover routes to the target first); Escape, Back, sign-in, and the acts that lead to a target Rover has no route to always pass | always | `AssignmentLoop` (agent) |
| Target lease | `timeouts.claim_lease_ms`, renewed by `claim.renew` | settings |

With the engine's map on, the engine's steering feed ranks the next target (`engine/map-steering.ts`): each agent gets a home area (the hottest area no other running agent works in, kept while it has heat), then the current screen, then the rest.

## Assignments

| Kind | Meaning |
|---|---|
| `assigned` | The ranked target |
| `random` | Drawn at random (the randomness share) |
| `free` | Nothing to assign (memory has no open target, or a mission) |

Each assignment ends `executed` (an act named the target and landed) or `skipped` (with the brain's reason), or stays open when the job ends. Run metrics report `follow_rate` = executed / (assigned + random). Findings are attributed to the job's latest assignment before they were reported ([settings.md](settings.md#run-metrics)).

## Run steering metrics

`GET /api/v1/runs/{run_id}` returns the run's live steering metrics in `run.steering`. Control caches them per run for 5 s, so `run.steering.computed_at` can be up to 5 s old.

## Check it works

```bash
curl -s -H "authorization: Bearer <API_TOKEN>" "<CONTROL_URL>/api/v1/runs/<RUN_ID>" | jq .run.steering.coverage
```
- `<API_TOKEN>`: an API token ([how to get one](../settings.md#get-an-api-token)).
- `<CONTROL_URL>`: control's URL, e.g. `http://localhost:8640`.
- `<RUN_ID>`: a run id (`run_…`) from **Runs**.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Assignments are `free` | Memory has no open target: every element was tried, or the describe calls don't list `elements`. |
| Acts come back "Not done: your assigned target is …" | Expected: the act ignored the assignment. The brain executes the target or calls `skip_target(reason)`. Counter: `assignment_refusals`. |
| Many skips | Read the skip reasons in `picks.outcome_reason`: targets that are gone, need data, or sit behind a dialog point at a stale map or a ranking problem. |
