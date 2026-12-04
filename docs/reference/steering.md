# Steering (control side)

Reference for people tuning exploration, contributors and coding agents. How control decides where agents explore next. Code grounds the data, Claude judges inside a target: each discovery agent holds one assignment at a time, on a target the checker of its job says is left, and Claude executes it (how is its own call: values to type, the follow-up the reason names) or skips it with a concrete reason. The agent side of the loop is in [exploration.md](exploration.md).

```mermaid
flowchart LR
  D["describe v2<br/>elements + confidence"] --> C["element candidates<br/>per screen"]
  O["element.outcome<br/>exit / local / inert / dead"] --> C
  C --> F["frontier scoring<br/>(built-in checker)"]
  F --> T["the checker's targets"]
  E["engine targets<br/>(engine runs)"] --> T
  Q["assignment.request<br/>from the agent"] --> N["next()<br/>asks the job's checker"]
  T --> N
  N --> S["assignment.offer<br/>one open assignment"]
  S --> P["assignment.result<br/>executed or skipped"]
  P --> Q
```

There is one assignment path. The agent asks with the `assignment.request` frame, control asks the checker of the job for its targets (`TargetAssignments.next`), stores the answer (`target_answers`), opens one assignment (`assignments`) and answers with `assignment.offer`. The agent reports what it did with the durable `assignment.result` frame. No RPC hands out targets.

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

The score ranks the built-in checker's targets. On a run the engine checks, the order is the engine's.

The weights were tuned on a synthetic-app simulation (`packages/control/test/steering-sim.test.ts`): steering reached 61 % of 57 screens in 150 steps vs 40 % for random clicks. The simulation is the regression guard for the weights.

## Hard limits

| Rule | Default | Where |
|---|---|---|
| One open assignment per job: asking again gives the same one until it has a result; a target the job skipped is not given to it again | always | `TargetAssignments.next` |
| The offer says where the target is (`where`): the names the map has for its screen and state. On an engine run it also carries the way there from where the job stands, as edges of the engine's snapshot whose control the checker has a label for. The way is worked out at each offer and not stored: asking again gives it from where the job stands then | always | `TargetAssignments.offered`, `steering/place.ts` |
| On an engine run the free targets near the job come first: on its screen, then by edges of the map; the engine's order decides between equals. Control says where a job stands from its last executed assignment, else from where the app starts. The engine gets the asking `job_id` with every request and can take this over | engine runs | `TargetAssignments.nearFirst` |
| In the agent: `route_to` with the screen id of the assignment walks the offered way, one act per step in the checker's label for the control, each checked against the name of the screen it leads to. Other screens are routed by `memory.route` as before | always | `Assignments.routeTo` (agent) |
| One job per target: a target open on another job of the project is not given out | always | `TargetAssignments.next` |
| A target a job executed is not given to that job again while the checker lists it for the same reason | always | `TargetAssignments.next` |
| A target a job of the run executed is held from the other jobs until the checker has taken the inputs of that act (an input that never arrived holds it only while its job is active) | always | `TargetAssignments.next` |
| An agent that makes this many acts in a row for something else gives its target back, skipped as `not_attempted` | 6 acts | `ASSIGNMENT_PATIENCE` |
| Diversity brake (built-in checker): an area above this share of the agent's steps is not a target | 25 % after 20 steps | `DEFAULT_FRONTIER.brake_share`, `brake_min_steps` |
| Area names: "Task" and "Tasks" (case, plural "s") count as one area for the brake and the run metrics | always | `areaKey`, `mergeAreas` |
| Missions are never assigned targets: the mission decides where the agent goes | mission jobs | `TargetAssignments.next` |
| In the agent: no act is refused for the assignment. An act executes it only when the brain sets `for_assignment` on that act; a skip is logged as the brain said it | always | `Assignments` (agent) |

On a run the engine checks, the targets left for a job come from the engine (`POST /engine/v2/targets`, [engine contract](engine-contract.md#map-routes)).

## Assignments

| The checker's answer | The job |
|---|---|
| Targets, one of them free | Gets an assignment on the first target no other job holds |
| Targets, none free | Stays unassigned; the agent explores by itself |
| Nothing left (a known empty list) | Stays unassigned, shown as "nothing left" |
| Unknown (the checker cannot say) | Stays unassigned, shown as "unknown" with the checker's reason |

Each assignment ends `executed` (the brain set `for_assignment` on an act and it landed) or `skipped` (with a reason code and the brain's reason), or stays open when the job ends. An act without the flag, such as the way to the target's screen, leaves the assignment open. The reason codes are `no_route`, `not_visible`, `blocked_by_layer`, `not_a_control`, `needs_data`, `app_blank` and `other`, chosen by the brain with `skip_target`, and `not_attempted`, written by the agent when the brain kept acting on other things. Run metrics report `assignments.follow_rate` = executed / (executed + skipped) ([settings.md](settings.md#run-metrics)).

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
| A job is never assigned | Look at the job's target state on the run page. "Unknown" names why the checker cannot say; "nothing left" means every element was tried, or the describe calls don't list `elements`. An agent older than the control's assignment frames does not ask at all. |
| The same assignment stays open after acts on its element | The acts did not carry `for_assignment: true`, or did not land. Only an act with the flag that lands executes the assignment; the brain can also call `skip_target(reason_code, reason)`. After 6 acts in a row without the flag the agent gives the target back (`not_attempted`). |
| Many skips | Read the skip reasons in the `assignments` table (`reason_code`, `result_json`): targets that are gone, need data, or sit behind a dialog point at a stale map or a ranking problem; `no_route` and `not_attempted` say the agents do not reach their targets. |
