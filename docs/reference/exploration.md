# Exploration (agent side)

Reference for people tuning agents, contributors and coding agents. How a Rover agent explores an app: it asks memory where to go, routes there without thinking per step, works through a checklist on arrival, and checks every action's effect itself. How control scores targets is in [steering.md](steering.md).

## The loop

```mermaid
flowchart LR
  S[shortlist] --> P[pick_target<br/>target + why, or override]
  P --> R[route_to<br/>replay, no brain per step]
  R --> C[checklist<br/>hover pre-check first]
  C --> A[act<br/>one goal each]
  A --> V{effect?}
  V -- yes --> C
  V -- no, after a deep-locate retry --> F[act_failed<br/>not a bug]
  F --> C
  C -- done --> S
```

| Step | Who decides | What happens |
|---|---|---|
| `shortlist()` | control | ~5 scored targets (screen + element or region), each with a one-line reason. The diversity brake and claims are applied in control. |
| `pick_target()` | Claude | A target with a short why, an override with its own target and reason, or free exploration. The agent records the pick, holds the claim and renews it while working. |
| route | agent | The known path is replayed from memory (see [Routes](#routes)). |
| `checklist()` | agent | Untried elements, untried input classes, Escape/Back, double-click, unscrolled parts. |
| `act()` | Claude, checked by the agent | One interaction plus its immediate follow-up. The agent checks the effect (see [Act-outcome check](#act-outcome-check)). |

Headless brains rarely ask for the shortlist or the checklist themselves, so the agent pushes both:

| Pushed into the `act()` result | When |
|---|---|
| Arrival checklist | First arrival at a screen in this session |
| Shortlist ("Memory suggests where to go next") | After 6 acts without a pick, when the current screen's checklist is done, or while the agent is in the area the diversity brake named. Only a shortlist with targets is pushed. |

If the brain acts after seeing a shortlist without calling `pick_target()`, the agent records an **implicit pick**: the shortlist target its instruction names, or an override with the instruction as the reason.

## Act-outcome check

Midscene's own "ok" is never trusted alone. After every act the agent compares the before and after screenshots with a pixel diff. No vision call is needed for that.

| Pixel diff | Outcome | Brain is told |
|---|---|---|
| Nothing changed (fewer than 24 pixels, or a change box ≤ 3 px thin such as a caret), also not within the grace period (`timeouts.grace_ms`) | the act is retried once with deep-locate (crop + re-locate every target) | still nothing: `act_failed`, "This is NOT an app bug by itself" |
| Nothing changed after an act that may change nothing visible (`press Escape`, `Tab` or `Shift`, `hover`, `wait`, `scroll`) | not retried, `verified: null` | "nothing visible changed (may be expected for this action)" |
| Changed in place | `local` | "changed this screen in place" |
| Another screen or overlay | `exit` | "went to another screen" |

The agent identifies the after-screen when it can: a different screen (or a new overlay) is `exit` even when few pixels changed, and the same screen with a big repaint (a re-sorted table) stays `local`. Browser actions (`go back`, resize) are neither timed nor retried. How the grace period, a second click on the same element and slow responses become findings: [findings.md](findings.md#gate).

When the expected screen or state is known (a route edge, or an element whose outcome memory knows), one yes/no vision question settles a disagreement. For an expected screen the question runs on the after-shot; for an expected change in place it runs on a crop around the changed area.

> [!NOTE]
> A failed act is never a suspect. The step's `result.verification` records the check, and the findings gate reads it before any suspect is accepted.

## Tries within one act

One `act()` is one intent, but Midscene can need several inputs to get there. The agent watches every input separately (its own before frame and first reaction) and splits the act's fact (`packages/agent/src/hands/tries.ts`):

| What happened | Fact for the try | Fact for the act |
|---|---|---|
| The same element pressed twice in a row, the first press changed nothing | `role: retry`, `retry_reason: no_reaction` | The second press, `signals: [repeated_input, first_input_no_reaction]` |
| The same element pressed twice, both changed something (paging twice) | none | Both presses, `signals: [repeated_input]` |
| A detour undone (a menu opened and closed again, a wrong dropdown dismissed) | `role: retry`, `retry_reason: undone` | The inputs after the detour |
| The act retried with deep-locate | `role: retry`, `no_reaction` (same element) or `missed_target` (another one) | The deep-locate try |

```mermaid
flowchart LR
  I[inputs of one act] --> M{matched to<br/>sub-steps?}
  M -- no --> W[one fact, as before<br/>tries_unmatched]
  M -- yes --> P[planTries]
  P --> R[retry facts<br/>evidence only]
  P --> A[act fact<br/>replayed]
```

Rules:

1. An instruction that asks for the repetition ("click + twice", "3 times") keeps every press and raises no signal.
2. The last input is never a retry, and an act that ends where it began keeps all its inputs: opening and dismissing was the instruction.
3. Two presses on the same element, the second one only after the whole grace period, are reported like a second click ([findings.md](findings.md#gate)); the first-try frame is the screen before the second press.
4. Retry facts come before the act's fact in `seq` order. A replay performs act facts only.

> [!NOTE]
> Every frame of a split act is masked like the act's own frames: credential fields typed before that input are blanked.

## Mission checklist

A mission's goal is split into checks (`packages/agent/src/explore/mission.ts`), from its wording only:

| Clause in the goal | Check | Done when |
|---|---|---|
| A change ("delete the item", "rename the project") | `do` | An act with the same verb or a synonym did something (not failed, not inert) |
| A verification ("verify…", "check that…", "it should no longer…") | `see` | A screen whose name, area, heading, open overlay, regions or controls name its place was seen after the earlier changes |
| A verification naming several places ("gone from the list and the board") | one `see` per place | Each place seen on its own |

```mermaid
flowchart LR
  G[mission goal] --> C[checklist<br/>in the briefing]
  C --> T[tracked on<br/>act, look, scroll]
  T --> D{done&#40;&#41;}
  D -- checks missing --> B[sent back once<br/>missing_checks]
  D -- all done --> E[mission ends]
  B --> D
```

1. The brain gets the numbered checklist in its briefing, when the goal has more than one clause.
2. `done(outcome: completed)` with checks missing returns `acknowledged: false` and the `missing_checks`, once. The brain does them or calls `done()` again and says why.
3. A mission that still ends with checks missing (or is `blocked`) ends with `[mission checks not done: …]` added to its summary. Nothing is passed over silently.

Counters: `mission.checks_missing` (sent back), `mission.ended_with_missing_checks`.

## Classification by trying

Every act that matches an element of the screen description sends an `element.outcome` to control:

| Outcome | Meaning |
|---|---|
| `exit` | leads to another screen (with the destination observation) |
| `local` | changes the screen in place |
| `inert` | nothing happened; not retried on that screen |
| `dead_control_candidate` | a high-confidence element that did nothing, even after the retry. Goes through the findings checks, never straight to a suspect |
| `hover_feedback` / `no_hover_feedback` | result of the hover pre-check |

The hover pre-check runs only on medium/low-confidence candidates, at most 3 per screen. It hovers the element and pixel-diffs its surroundings. Visible feedback raises the confidence one level.

## Single-goal acts

Chains like "open Settings, change the theme and go back" are rejected before anything runs. The brain gets a hint with the first goal to send instead.

| Accepted | Rejected |
|---|---|
| `type 'abc' into Title and click Save` | `open Settings, then switch to dark mode` |
| `open the Status menu and choose Done` | `go to Members then invite a new member` |
| `press Escape` | `1. open Settings 2. click Labels` |

Questions are rejected the same way: `act()` does things, `look()` finds things out. The hint tells the brain to call `look()`.

| Accepted | Rejected |
|---|---|
| `type "what is this?" into Title` | `count how many tasks are in Done and tell me` |
| `check the "Remember me" box` | `is the Save button disabled?` |

## Routes

`route_to(screen)` and every `pick_target` on another screen replay the known shortest path from control's memory:

1. Each hop replays its recorded Midscene flow: one locate per action, no planning call. A recorded flow that no longer runs falls back to planning the hop's action once.
2. Intermediate stops are confirmed with one yes/no vision question instead of a full describe (`vision_cost.skip_on_route_prediction`, default on). Off: every stop is described and identified.
3. The final stop is described and identified as usual.
4. A hop that lands elsewhere is sent as `route.edge_broken` and the replay stops there.

The replay only starts from the current screen. A path that starts on another screen, or one control can only offer from app start (the sign-in screen), returns `no_path` without acting. So does a `memory.route` call control can't answer.

## Describe reuse

`observe()` skips the describe call when the screenshot was already described moments ago (`vision_cost.skip_identical`, default on).

| `identical_match` | Reused when | Then |
|---|---|---|
| `pixels` (default) | Same size and at most `identical_max_changed_pixels` (default `0`) pixels differ in any RGB channel, against the last `reuse_recent_descriptions` (default `4`) described screenshots | Same as the last one: description and location reused, no identify. An older one (back on a list after a detail): description reused, the screen is identified again so the map records the visit. |
| `phash` | 64-bit dHash within `identical_phash_distance` of the last screenshot only | Description and location reused (the behaviour before Round A) |

> [!IMPORTANT]
> Reuse never applies to act checks (pixel diff + `verifyAct`), suspect-gate symptom checks or repro checks: they always see the real screenshot. `phash` mode can hide a small change (a toast, a changed counter) from the brain; keep `pixels` unless you are measuring.

Counters: `describe_calls`, `describe_reused`. **Quality effect: none expected** in `pixels` mode with tolerance `0` (only byte-identical screenshots are reused). Measure `describe_reused / (describe_calls + describe_reused)` and the run's screens and findings against a run with `skip_identical: false`.

## Describe prompt v2

The screen description adds three lists, so details that hid bugs in earlier runs reach the brain:

| Field | Example |
|---|---|
| `elements` | `New task [button]; row title link [link]; sort arrow [icon, low]` (type + interactivity confidence) |
| `counters` | `Showing 1-16 of 41` |
| `occlusions` | `floating help button covers the Next link` |

Area and overlay names reuse the map's vocabulary and never carry content (record titles, ids, counts, theme words).

### Clipping and contrast questions

With `vision_cost.ask_clipping_contrast` on (default), two explicit questions are added. Small vision models rarely report these by themselves.

| Prompt | Fields | Placement | Effect |
|---|---|---|---|
| Describe | `clipping`, `low_contrast` | Before `elements`, so a long element list can't cut them off | A "yes" becomes an anomaly: `Clipped or overlapping: …` / `Hard to read (low contrast): …` |
| Suspect-gate symptom check | `clipping`, `low_contrast` | After `answer` | Noted in the gate explanation as `(also seen: …)`; the yes/no answer is unchanged |

Each field is `"no"` or a short phrase. Parsing accepts prose (`"Yes, the last column is cut off. Maybe intended."` → `the last column is cut off`), booleans and `{answer, what}` objects; anything that reads as a no adds nothing. Repro checks don't ask.

> [!NOTE]
> Quality effect: unknown. Measure `describe_clipping` + `describe_low_contrast` per run (see [settings.md](settings.md#agent-counters)) and how many layout findings get confirmed vs. dismissed, with the switch on and off.

## Setup-chain hint

Some bugs show only on a screen *other* than the one where a preference was set: a page that ignores dark mode, a language switch that misses a dialog. With `brain.setup_chain_hints` on (default), the act output carries a `Hint:` line that walks the brain through a chain.

```mermaid
flowchart LR
  A[Screen with a preference control] -->|offer, once per screen| B[Brain changes it]
  B --> C[Visits other screens]
  C -->|1 of 3, 2 of 3| C
  C -->|3 screens| D[Done: change it back]
  B -->|changed back right away| E[Reminder: check other screens first]
  C -->|changed back after 1 or 2| F[Chain ends early]
```

| Detected | How |
|---|---|
| Preference controls | Element and primary-control labels: theme / dark mode / appearance, language / locale, density / compact, font or text size / zoom, units / currency / date format, time zone / UTC. A bare `Dark`, `Units`, `UTC`, `GMT` or `Zoom` counts only on a toggle-like element (toggle, checkbox, select, tab, button, menu item), never as a primary control. |
| A change | The act instruction has a change verb (switch, set, select, toggle, ...) and names a preference kind, and the act succeeded. |

| Counter | Meaning |
|---|---|
| `setup_chain_hints` | Hint lines shown |
| `preference_toggles` | Acts that changed a preference |

> [!NOTE]
> Quality effect: unknown. Measure `preference_toggles` per run and findings on screens visited after a toggle, with the switch on and off.

## Brain context reset (opt-in)

By default the brain resumes one Claude session until the context cutoff (`brain.session_cutoff_tokens`). With `brain.context_reset.enabled` (default **off**), it can instead restart with a small context at a natural boundary.

```mermaid
sequenceDiagram
  participant R as Brain runner
  participant C as Claude (old session)
  participant N as Claude (fresh session)
  R->>C: continue (resumed part)
  Note over R: between parts: ≥ after_steps steps since the last reset AND the area changed
  R->>C: "write down every open lead, question and plan" (no tools)
  C-->>R: notes
  R->>N: compact brief + the notes, same system prompt
```

| Setting | Default | Meaning |
|---|---|---|
| `brain.context_reset.enabled` | `false` | Turn the reset on |
| `brain.context_reset.after_steps` | `20` | Steps since the last reset before one may happen |
| `brain.context_reset.at_area_change` | `true` | Also require that the area (`app_area`) changed since the previous part |

The compact brief carries the step count, the current screen, areas visited with step counts, screens visited, suspects already reported, the last 5 steps, and the brain's own notes **in full**. The browser, the app state and the Rover session stay the same. Counter: `brain_resets`.

> [!WARNING]
> A reset drops everything the notes don't mention. Quality effect: unknown. Measure findings per hour, confirmed findings and screens visited per run against runs with the reset off, and read a few briefs in the agent log ("brain context reset at step N") before turning it on widely.

## Deep-locate

Targets under ~50 px get a second, cropped locate pass. The refined point must stay inside the first pass's box; otherwise the first pass is kept. Steps record the point that was actually tapped.

> [!WARNING]
> Unbounded refinements moved taps on short text links off the link (onto the table row) and produced "clicking X does nothing" false positives. Keep the inside-the-box rule.

## Action-type coverage

The checklist asks *which controls* were tried; action-type coverage asks *which ways of using a screen* were tried. Per screen, the agent records the kinds below and gives the brain one short line: "Not tried here yet: …" (at most 3 kinds). The diversity brake is unchanged.

| Kind | Counted when | Offered on |
|---|---|---|
| `back` | act "go back": Rover runs the browser's history Back itself | every screen |
| `escape` | Escape key pressed | every screen |
| `odd_chars` | typed text with a plus, ampersand, angle bracket, quote or backtick | screens with a text field |
| `long_text` | typed text of 120+ characters | screens with a text field |
| `empty_submit` | submit/save/search with empty or cleared fields | fields plus a button (keyboard-only: fields alone) |
| `double_click` | a double click | screens with buttons (not for keyboard-only personas) |
| `resize` | act "resize the window to mobile width" (390×844); "restore the window size" undoes it | every screen |
| `theme_toggle` | toggling theme / dark mode | screens with such a control |

| Persona | When the hint comes | Order |
|---|---|---|
| Chaos (name, prompt or habits mention chaos, "break the app" or absurd input) | after every act | odd characters, long text, empty submit first |
| Keyboard-only (name, prompt or habits mention keyboard only, only the keyboard or no mouse) | after every act | Escape, Back, empty submit first; never double-click |
| Others | on arrival, with `checklist()` / `pick_target`, then after every 3 acts on the screen without one | Back, Escape, odd characters first |

Switch: `brain.action_coverage_hints` (default `true`). Off also turns off the browser Back and resize actions (Midscene then gets those instructions as before). Counters: `action_kind.<kind>` per act, `action_hints` per hint shown ([settings.md](settings.md#agent-counters)).

> [!NOTE]
> Midscene can't use the browser's history or window size, so "go back" and "resize the window …" must be the whole instruction. "go back to the list and open the first task" is a normal (multi-goal, rejected) act.

## Which screen the agent is on

The checklist, action-type coverage, the setup-chain hint and the act-outcome check keep their notes per screen. The agent names a screen the way the map does:

| Control answered `screen.identify` | Per-screen key |
|---|---|
| Yes | The map's screen id |
| No (offline, grey zone, new) | The identity key from the description, in the map's bucket form: area, kind, overlay |

The identity key comes from `@roverqa/shared` (`identity.ts`), the same rules control applies, so the agent and the map agree on what is one screen. Theme words, ids, quoted titles, text after `:` or ` - `, and kind words in the area ("Tasks List") stay out of the key. Details: [screen-identity.md](screen-identity.md#normalised-names).

The agent compares keys in the bucket form the map matches with (`keyBucket`): singular words and one name per synonym group, so "Task" and "Tasks", or "Login" and "Sign in", share one checklist and one coverage count, and a move between them is a change in place, not another screen. The map also matches an overlay whose name sits inside another's ("menu" in "profile menu"); the agent's single key does not.

The agent sends the description as the describer gave it (the overlay too), so control can re-derive the key from the stored text when the rules improve.

The project's name comes with every job (the session briefing's `project_name`), so the agent leaves the app's own name out of its keys the way control does, even while control is unreachable (`projectKeyContext`).

## Hands

The explorer and the replayer act on the app through one module, `agent/src/hands/`. Both locate, act, capture (masked), wait and time a response the same way, so a replay measures what discovery measured.

```mermaid
flowchart LR
  E[Explorer<br/>host/act.ts] --> H
  R[Replayer<br/>repro/runner.ts] --> H
  H[Hands<br/>hands/hands.ts] --> C[Credential seam<br/>masking/hands.ts]
  C --> P[Browser port<br/>hands/port.ts]
  P --> B[BrowserHands<br/>Midscene + Playwright]
```

| Part | File | What it does |
|---|---|---|
| Hands interface | `hands/index.ts`, `hands/types.ts` | What both callers get: `act`, `locate`, `capture`, `peek`, `look`, `watch`, `settle`, `waitForScreen`, `clickAgain`, `timing`, `isTimed`, `setup`, `fact` |
| Shared hands | `hands/hands.ts` | The one implementation: locating with a retry, the first look after an act, the grace poll, the response timing |
| Browser port | `hands/port.ts` | The raw browser, one call per Midscene or Playwright operation; tests use fakes |
| Web port | `hands/browser.ts` | Midscene `aiAct` / `aiLocate` on Playwright Chromium, navigation guard, flow replay |
| Recorded actions | `hands/recorded.ts` | Replays a recorded click, key or typing step without a model |
| Response probe | `hands/probe.ts` | The input moment of an act (`inputMoment`) and the grace poll (`watchForChange`) |
| Reaction watch | `hands/reaction.ts` | Watches the screen from each real input of a planned act, while Midscene is still busy: first reaction, last change |
| Timing rules | `hands/timed.ts` | Which acts are timed and retried, browser actions, whether a retry hit the same element |
| Deep-locate | `hands/deep-locate.ts` | The cropped second locate pass ([Deep-locate](#deep-locate)) |
| Also moved | `hands/dump.ts`, `hands/typed-value.ts`, `hands/vision-guard.ts` | Midscene dump mapping, date and time inputs, the one-image vision guard |

Callers judge: did the act do what it was meant to, is the symptom there. The hands only perform and measure.

### Rules both callers share

| Rule | Value | Where |
|---|---|---|
| A response counts from | The input: after Midscene's plan, or after a recorded action's vision locate. Never before Rover's own work. The browser reports each input right before it reaches the page (`ActOptions.onInput`); without that, the input moment is estimated from Midscene's dump. | `ReactionWatch`, `inputMoment`, `SharedHands.act` |
| First reaction | Watched from the last input of the act: a plain screenshot every 250 ms, a local pixel diff against the screen right before that input, no vision calls. Frames stay in memory and are never stored. Without a reaction within the grace period the watch stops; after one it goes on every second until the act returns, so a late change still counts. Not watched: the first look's time, an upper bound (`first_look_at` on the fact). | `ReactionWatch`, `ActPipeline.run` |
| First look after an act | `settle_ms` after the input, on the hands' clock. No second wait when the act already waited that long. | `SharedHands.look` |
| Small targets | Deep-locate (a cropped second pass) for targets under 50 px, with `vision_cost.crop_when_region_known` on. The replay asks for it too. | `BrowserHands.locate`, [Deep-locate](#deep-locate) |
| A typed value that did not stick | Reported on the act that typed it (`typedMismatches`). A planned act fails; a replay goes on, and a replay that saw no symptom is inconclusive. | `SharedHands.act`, `takeTypedMismatches` |
| Same screen | dHash distance ≤ 12 (`SAME_SCREEN_PHASH_DISTANCE`): navigation in a plan, a replaced screen, the replay's screen checks. | `hands/screen.ts` |
| Settle | After the first change, look every 250 ms until the screen is still for 500 ms (`SETTLE_QUIET_MS`): `settled`. Still changing at the end of the grace period: `not_settled`. No change: `no_reaction`. Runs after the grace logic and changes none of its numbers. | `SharedHands.settle`, `ActRun.settle` |
| Action fact | One `action.fact` per act (discovery: after its `step`; replay: per replayed step) ([engine contract](engine-contract.md#action-fact)): the action by content description, every input of the act in order (`action.sequence`: a select is two clicks, a typed field is a click and the text), before and settled frames, input moment, first reaction, settle. `action` is the last input. A fact that breaks the contract is dropped and logged; the act goes on. | `hands/fact.ts`, `SharedHands.fact` |
| Baseline frame | On the first act on a newly reached screen (the first act, or a screen other than the last act's before frame by the same-screen rule), the hands wait `ROVERQA_BASELINE_MS` (default `300`, `0` = off) and take the before frame again. The new one is the before frame; the first goes to the act's fact as `baseline`, stored like the others. Cost: one wait and one screenshot per newly reached screen. | `hands/baseline.ts`, `SharedHands.before` |

The replayer also sends live `repro.progress` (reset, setup, replay or AI steps per step, brain, check) for the finding's page.

The replayer sends action facts too, with `source: replay` and the same frame as discovery:

- One fact per replayed step that makes an input: located actions, or an AI step. A setup action, a scroll step, the sign-in before a brain-guided attempt and the brain's own acts send none.
- A repro job has no session, so its facts are keyed by job and `attempt`, and `session_id` is null. Each fresh browser (an attempt, or its redo with AI-located steps) is the next `attempt`, from 0, and `seq` starts at 1 there. `step_id` and `plan_id` are null.
- The settle wait starts after the step's own screen wait, so the replay's waits and measurements stay as they were. Cost: about 500 ms per step that changed the screen (longer while it keeps changing, up to the grace period).
- A measured trigger's first reaction is the measured response. Its fact is sent before any second click.
- A step's before frame follows the baseline rule above, so the trigger has a baseline frame whenever it is the first act on its screen.
- A step that couldn't run sends a fact with `act_status: failed` and no after frame.
- A step with several actions (a select, a click then typing) lists them all in `action.sequence`. A plan step built from a fact replays them all, in order (`factReplayActions` in `@roverqa/shared`).

An engine's verification replay sends facts the same way, with its `plan_id`.

A fact's `environment.app_version` is the run's `build_id` (`POST /api/v1/runs`), for discovery and replay alike. Without one it is null.

> [!NOTE]
> The old paths under `agent/src/runtime/` and `agent/src/repro/replay.ts` re-export from `hands/`, so existing tests import them unchanged. New code imports `hands/index.js`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `action_kind.back` stays 0 | The brain ignores the hint: check `action_hints` > 0, and that the act was exactly "go back" |
| Many `act_failed` on small links | Keep `vision_cost.crop_when_region_known` on: deep-locate runs only with it. Check the vision model is served and is an instruct model without thinking (`roverqa-agent doctor`). |
| Brain keeps getting "Rejected: this act() has N goals" | The persona prompt asks for long goals; keep it to one interaction per act. |
| `shortlist()` is always empty | Control is offline, or memory has no open targets yet; the agent falls back to free exploration. See [steering.md](steering.md#troubleshooting). |
| `describe_reused` stays near 0 | Animated or blinking content (a caret, a spinner, a clock) changes pixels every shot; raise `identical_max_changed_pixels` a little (e.g. `50`) and compare. |
| `setup_chain_hints` is high but `preference_toggles` stays at 0 | The brain ignores the hint (check the persona prompt), or the app's control labels aren't detected; compare the step's `elements`. |
| Too many `Clipped or overlapping` anomalies on intended truncation (ellipsis, carousels) | Turn `vision_cost.ask_clipping_contrast` off and compare `describe_clipping` and dismissed findings. |
| With the context reset on, the brain repeats work after a reset | The notes missed it: lower `after_steps` is not the fix; check the persona prompt asks the brain to keep notes, or turn the reset off. |
| `action fact dropped: …` in control's log | The fact broke the contract (often a browser viewport below 320×240). The act ran as usual; fix the viewport in the project settings. |
| Facts carry `first_look_at` on most acts | The browser port doesn't report inputs (`ActOptions.onInput`), so reactions are timed only at the first look. Check the port passes `onInput` to every device action. |
| A replay times a response differently from discovery | Both must go through `hands/`. Check the caller doesn't call the browser port directly for the act, the first look or the grace poll. |
| `tries_unmatched` grows | The browser port reports inputs that don't line up with Midscene's sub-steps; the act stays one fact. Check `onInput` passes the action's name. |
| A mission keeps ending with `[mission checks not done: …]` | Read which check: a place the screens never name (rename the place in the goal to the app's own word), or a change the brain skipped. |
| Route always fails at the same hop | The edge is broken in the app or the recorded flow is stale; control marks it from `route.edge_broken`. |
