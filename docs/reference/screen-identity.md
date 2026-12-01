# Screen identity

How control decides which screen an observation belongs to, and which pairs it asks you to review. For contributors and coding agents changing the matcher. The map pages that draw the result are in [map-views.md](map-views.md); the records are in [data-model.md](data-model.md).

The code: `shared/src/identity.ts` (keys and names, used by the agent and control), `control/src/memory/identity.ts` (the layout key), `control/src/map/state.ts` (the decision), `control/src/map/visual.ts` (the screenshot signal), `control/src/map/engine.ts` (storage, replay, review queue), `control/src/map/rebuild-queue.ts` (when rebuilds run).

## Signals

| Signal | From | Says | Weak spot |
|---|---|---|---|
| Identity key | The description: area, kind, overlay | Coarse bucket: "Tasks › Detail › edit task" | The describer wavers ("Task"/"Tasks", "dialog"/"form") |
| Text embedding | `canonical_text` (area, kind, title, nav, overlay, regions) | Close texts = same screen | A record's title moves it more than the page does |
| Layout key | Key + nav + regions + control labels, no title | Same structure = same page | Only when the description lists enough structure |
| Layout signature | The screenshot (control computes it) | Same edges in the same places = same page | Scrolled pages and empty states look different |
| Route prediction | The previous screen (a scroll, a known edge) | Where the agent should be | Only for that one candidate |
| Vision check | The agent asks the vision model | Same as one candidate, or none | Only in the grey zone |

## Matching order

```mermaid
flowchart TD
  O[observation] --> R{route prediction fits?}
  R -- yes --> M[matched]
  R -- no --> C["candidates: screens with an overlay iff this one has one<br/>(overlays: same overlay name too)"]
  C --> K{"same key and text ≥ match threshold?"}
  K -- yes --> M
  K -- no --> OV{"overlay: same area + name,<br/>page beneath alike?"}
  OV -- yes --> M
  OV -- no --> L{"same key and same layout key?"}
  L -- yes --> M
  L -- no --> V{"same area and layout ≥ visual_match_threshold?<br/>(another area: text after penalty ≥ floor)"}
  V -- yes --> M
  V -- no --> E{"same area, text ≥ match threshold,<br/>layout not clearly different?"}
  E -- yes --> M
  E -- no --> G{"same key, text ≥ grey-zone floor,<br/>layout not clearly different?"}
  G -- yes --> GZ["grey zone: vision check<br/>(best grey_zone_candidates)"]
  G -- no --> N[new screen]
```

- Scores are always against each screen's **canonical observations**, never single-link over all members.
- The full replay (`rebuild`) and the incremental path make the same decisions: same inputs, arrival order.
- The route prediction needs the same area and overlay as the predicted screen and the text at the grey-zone floor; the describer's kind may differ (list vs dashboard after a scroll).
- The vision check is asked about exactly the grey-zone candidates the matcher weighed (`MatchState.greyZoneCandidates`, at most `grey_zone_candidates`, best first), scored against the current screens. A screen that a merge gave a second canonical is offered too, and a screen whose screenshot is clearly another page is not.
- The agent's vision answer applies at once to that one observation. Observations or corrections stored after it were matched before the answer, so one rebuild of the project follows 5 minutes later, however many answers arrive in between. An observation that anchors its screen is replayed at once.
- Rebuild requests for a project coalesce: one runs, and every request made meanwhile joins the single one queued behind it.

## Normalised names

The describer's words are kept for display. Matching compares a normalised form.

| Name | Rule | Example |
|---|---|---|
| Area | Lowercase, every word singular, one name per synonym group | "Tasks" = "Task"; "Login" = "Sign In" = "authentication"; "Search Results" = "Search" |
| Area | The app's name inside a longer area is dropped | "Sign in to Acme" → "sign in" |
| Area | The app's own name as the whole area falls back to the selected nav item, then the title | "Acme" with "Settings" selected → "settings" |
| Overlay | Singular, synonyms, one verb per meaning, noise words dropped | "Profile menu" = "user menu"; "Create task" = "New task"; "Remove member confirmation" = "delete member" |
| Overlay | One name's words all inside the other's | "menu" = "profile menu" |

The app's name is the project's name. Control's map and the agent build the same key context from it (`projectKeyContext`), so the agent's own screen keys (ledger, coverage, `exit`/`local`) agree with the map.

One area rule and one name builder serve every package (`shared/src/identity.ts`):

| Function | Does | Used for |
|---|---|---|
| `sameArea(a, b)` | Compares the area buckets above | Matcher, steering brake, claims, the agent's "move on" check |
| `screenName(key)` | Builds `Area › Kind [› overlay]` from the key | Screen names in the map, the agent's name while control is offline |
| `screenNameArea(name)` | Reads the area back from a name | Agent steering |

> [!NOTE]
> The area is a **hint**, not a filter. A screen in another area can still match: same layout, and the text at the grey-zone floor after `cross_area_penalty`.

## Layout signature

A 48 × 30 grid of edge density: the mean luminance gradient per cell, log-scaled, compared with a centred cosine.

| Property | Why |
|---|---|
| Edges, not colours | Light and dark theme of a page have the same edges |
| Centred cosine | Contrast doesn't matter |
| Coarse grid | Text and row content average out; panels, cards and columns stay |
| Stored per observation | `observation_visuals`, recomputed when `VISUAL_VERSION` changes; computed from the stored screenshot, so old data gets it too |

Measured on the sample app (pairs of screenshots in the same area, both calibration sets below):

| Pair | Layout similarity |
|---|---|
| Same page, other data or theme (another task, another project's board, dark mode) | 3 in 4 above 0.66 |
| Same page scrolled, or results vs empty state | 0.3-0.5: the text and the route prediction decide these |
| Two different pages in one area (list vs detail, projects vs one project) | below 0.5 on the demo map |
| Settings tabs (one area, one kind, same frame) | up to 0.77 |

Another kind (an empty state vs an error page, both mostly blank) needs a closer layout: halfway between the threshold and 1.

## Overlays

An overlay screen is **its name over its parent page**:

- it never matches a screen without an overlay, and a page never matches an overlay screen;
- it matches an overlay screen with the same normalised name in the same area, whatever kind the describer gave the page beneath ("dialog", "form", "detail"), as long as the page beneath looks alike (layout ≥ `visual_match_threshold`, or the same kind when there is no screenshot). A modal's own edges make any two pages beneath it look closer, so the bar is the match threshold, not the doubt floor;
- another overlay over the same page is another screen, however alike the screenshots are: a dropdown changes few pixels.

The dashboard folds overlay screens into their parent card ([map-views.md](map-views.md)).

## Review queue

An uncertain pair asks you: is this observation's screen the same as that candidate screen?

| Rule | Why |
|---|---|
| Never a self-pair | An observation already in its candidate screen asks nothing: the vision check or the matcher said "same", or a merge made them one |
| One open pair per pair of screens | Ten look-alike observations are one question |
| None once you decided that pair of screens | "Different" for screens A and B holds for every later observation |
| No doubt below `visual_doubt_floor` | Clearly different layouts get a new screen, not a question |
| Same layout above `visual_match_threshold` | Matched automatically, not a question |

Resolved pairs stay in the table (history, and **Reopen** needs them).

## Existing maps

A map built by an older control gets cleaned once per project, at the first start of a control with identity v3 (or with `rebuild-map`):

```mermaid
flowchart LR
  A["remember the old screens"] --> B["replay with v3<br/>(keys re-derived, signatures backfilled)"]
  B --> C["old screens v3 joined,<br/>plus same-page leftovers"]
  C --> D["one merge correction per group<br/>created_by system:identity-v3"]
```

- The merges are ordinary corrections: listed in the map's corrections, undoable one by one, and kept by any later replay (also by an older control).
- Your corrections replay as before. Screens you split apart, or reviewed as "different", are never merged.
- It only merges. A screen v3 would split stays as it is; split it in the map.

To run it by hand on a compose install (bash, in the repo; use the compose file you started with):

1. Stop control (it keeps the map in memory):

   ```bash
   docker compose -f deploy/docker-compose.yml stop control
   ```

2. Back up its data volume:

   ```bash
   docker run --rm -v <DATA_VOLUME>:/data -v "$PWD":/backup alpine tar czf /backup/control-data.tgz -C /data .
   ```

   - `<DATA_VOLUME>`: the control data volume, e.g. `roverqa_control-data` (`docker volume ls`).

3. Run the cleanup:

   ```bash
   docker compose -f deploy/docker-compose.yml run --rm --no-deps control node packages/control/dist/cli/rebuild-map.js
   ```

4. Start control again:

   ```bash
   docker compose -f deploy/docker-compose.yml start control
   ```

Check it works: step 3 printed one JSON line per project with `before` and after counts of screens and open pairs, and `merged_groups` (old screen names, survivor first). The map's corrections list shows the merges (`system:identity-v3`). `--force` repeats the cleanup on a project that had it; `--no-merge` only replays.

> [!WARNING]
> Undoing these corrections brings the old screens back only under an older control: v3 itself joins most of them again. Keep the backup until you've checked the map.

## Settings

All under `embedder` in the settings ([settings reference](settings.md)).

| Setting | Default | Effect |
|---|---|---|
| `match_threshold` | 0.985 | Text similarity for a match within the same key |
| `grey_zone_floor` | 0.97 | Below: no grey zone, a new screen |
| `grey_zone_candidates` | 4 | Most candidates one vision check offers |
| `visual_match_threshold` | 0.7 | Layout similarity for "same page, other data"; `1` turns the layout signal off |
| `visual_doubt_floor` | 0.5 | Below: clearly different pages (no text-only match across kinds, no doubt) |
| `cross_area_penalty` | 0.005 | Taken off the text similarity of a screen in another area; `1` = areas never mix |

> [!WARNING]
> The text thresholds are calibrated for `Xenova/multilingual-e5-small`. Another embedder needs its own thresholds (and, with other dims, a migration: decision M8).

## Calibration

The defaults come from a harness that replays observations through the matcher and compares the screens with labelled true screens.

| Set | Observations | True screens |
|---|---|---|
| Crawl of the sample app: every route, several data variants each (tasks, projects, filters, empty states, dialogs, menus), light and dark theme, 1440 × 900, described twice by the vision model the stacks use | 212 | 38 |
| A 2-agent demo run's map on the sample app (1280 × 720, a smaller vision model), labelled by page | 712 | 26 |

| Matcher | Sample app crawl: screens / extra / wrong merges / queue | Demo map: screens / extra / wrong merges / queue |
|---|---|---|
| v2 (text + key bucket) | 59 / 26 / 5 / 29 | 40 / 14 / 0 / 45 |
| v3 | 39 / 4 / 3 / 0 | 32 / 6 / 0 / 0 |

- "Extra" = screens beyond one per true screen. The queue in the harness has no vision answers, so every v2 pair is a self-pair.
- v3's 3 wrong merges need the describer: the settings tabs (and their user menus) share one area, kind and title.
- Embedders on the same harness (best thresholds each, layout signal on): e5-small scored best; e5-base, e5-large and bge-m3 were not better and cost 2-3× the RAM.

## Troubleshooting

| Symptom | Fix |
|---|---|
| One page split by data ("Tasks › Detail (2)") | Check `observation_visuals` has signatures (control needs the screenshots in its blob store); lower `visual_match_threshold` a little |
| Two pages merged | Split the screen in the map (a correction); if it repeats, raise `visual_match_threshold` |
| Every overlay of a page is one screen | The describer gives them one name; check the descriptions' `overlay` |
| Settings tabs in one screen | The describer gives the tabs the same area, kind and title; split them in the map |
| Review queue empty while the map looks wrong | The queue only holds real doubts; split or merge in the map directly |
