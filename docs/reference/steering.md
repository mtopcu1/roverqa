# Steering (control side)

Reference for people tuning exploration, contributors and coding agents. How control decides where agents explore next. Code grounds the data, Claude judges: control returns a short list of scored targets, and Claude picks one or overrides it with its own reason. The agent side of the loop is in [exploration.md](exploration.md).

```mermaid
flowchart LR
  D["describe v2<br/>elements + confidence"] --> C["element candidates<br/>per screen"]
  O["element.outcome<br/>exit / local / inert / dead"] --> C
  C --> F[frontier scoring]
  F --> S["steer.shortlist<br/>~5 targets + reasons"]
  S --> P["steer.pick<br/>shortlist / random / override / free"]
  P --> L["target claim<br/>lease, renewed"]
  P --> R["memory.route<br/>replayable path"]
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
| Shortlist size | 5 targets, at most 2 per screen | `DEFAULT_FRONTIER.limit`, `per_screen` |
| Diversity brake: an area above this share of the agent's steps is left out of the shortlist | 25 % after 20 steps | `DEFAULT_FRONTIER.brake_share`, `brake_min_steps` |
| Diversity brake in the agent: inside the braked area, while the last shortlist has targets elsewhere that the brain hasn't answered, an act that doesn't name one of them is refused with a hint; Escape and Back always pass | at most 2 refusals in a row | `MAX_BRAKE_REFUSALS` (agent) |
| Area names: "Task" and "Tasks" (case, plural "s") count as one area for the brake and the run metrics | always | `areaKey`, `mergeAreas` |
| Missions: the map areas the mission goal names (whole words, plural or not) are never braked; their steps still count toward the total | mission jobs | `missionAreas`, `FrontierInput.brake_exempt` |
| Random share: slots drawn score-weighted at random | the run's discovery `randomness` (default 20 %) | `DiscoveryMode.randomness` |
| Free exploration offered | every 10th shortlist, or when nothing is open | `SteeringOptions.free_every` |
| Target lease | `timeouts.claim_lease_ms`, renewed by `claim.renew` | settings |

## Picks

| Pick | Meaning |
|---|---|
| `shortlist` | Claude chose a shortlist target |
| `random` | Claude chose a slot that was drawn at random |
| `override` | Claude chose its own target, with a reason (also recorded as an implicit pick when it acts without calling `pick_target`) |
| `free` | Free exploration, no target |

Findings are attributed to the job's latest pick before they were reported, so run metrics can compare findings per pick type ([settings.md](settings.md#run-metrics)).

## Autopilot (opt-in)

With `brain.autopilot_obvious_steps` on (default **off**), Rover takes the obvious next step itself instead of waiting for the brain to pick.

| Condition (all must hold) | Then |
|---|---|
| The act succeeded, the screen is not new, its arrival checklist is done, and the pushed shortlist has exactly one target | Rover calls `pick_target` on it (why: `(autopilot) …`), routes there, and returns the new screen, its checklist and a `Hint: Autopilot: …` line in the act result |

The pick is recorded like any other shortlist pick. Suspects still come only from the brain through `report_suspect` and the gate. Counter: `autopilot_steps` (route steps taken, at least 1 per autopilot pick).

> [!NOTE]
> Quality effect: unknown. Measure `autopilot_steps`, screens visited and findings per hour against runs with it off. A route that fails during autopilot is reported to the brain as suspicious, like any broken known path.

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
| Shortlist is empty and `free_exploration.offered` is true | Memory has no open exits: every element was tried, or the describe calls don't list `elements`. |
| `brake` is set on every shortlist | One area holds more than 25 % of this agent's steps; the shortlist sends it elsewhere until the share drops. |
| A mission keeps getting pushed out of its own area | The goal doesn't name the area as the map does. Use the map's area name in the goal, for example "Settings" rather than "config page". |
| Acts come back "Refused by the diversity brake" | Expected while the agent is in an area above 25 %: it should `pick_target` a listed target elsewhere. After 2 refusals in a row the next act passes, so a dialog can be closed. |
| Many `override` picks | Claude prefers its own targets. Compare findings per pick type in **Runs → Run metrics** before changing weights. |
| With autopilot on, the brain seems to skip screens | The autopilot only fires when the checklist is done and there is one target; compare `autopilot_steps` with screens visited, or turn it off. |
