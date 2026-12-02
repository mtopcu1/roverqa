# Map views

How the dashboard's **Map** page draws the screen map: the two tabs, the label rules, how loops are found, the review of uncertain pairs and the screen panel. For contributors changing the map UI.

The data behind it is the derived layer in [data-model.md](data-model.md). How observations become screens is in [screen-identity.md](screen-identity.md).

## The two tabs

| Tab | Shows | Use it to answer |
|---|---|---|
| **Screens** | One card per distinct screen, one swimlane per area | What does the app look like, and how is it connected? |
| **Flows** | One lane per finding (its repro path), then the agent journeys, start on the left | What is the shortest way to each bug, and which way did the agents go? |

The tab, the selected screen and the Flows filters live in the URL, so every view can be linked:

```text
/map?view=flows&fstatus=<STATUSES>&flayer=<LAYERS>&frepo=<REPOS>&finding=<FINDING_ID>&journeys=1&run=<RUN_ID>&agent=<AGENT_ID>&persona=<PERSONA_ID>&screen=<SCREEN_ID>
```

- `<STATUSES>`, `<LAYERS>`, `<REPOS>`: the selected chips, comma-separated (`confirmed,filed`). No parameter means the default (Confirmed + Filed for status, any layer, any repo); `any` means none selected.
- `<FINDING_ID>`: shows only that finding's lane, and in the journeys only the journey that reported it. This is the link target for "show the repro flow".
- `journeys=1`: the **Agent journeys** section is open.

```mermaid
flowchart LR
  M["getMap<br/>screens + transitions"] --> D["derive.ts"]
  S["session steps<br/>(Flows only)"] --> D
  F["listFindings + listFindingPaths<br/>(Flows only)"] --> FV
  D --> SV["ScreensView<br/>layoutScreens"]
  D --> FV["FlowsView<br/>flow-model.ts, journeyLanes"]
  SV --> C["ScreenCard"]
  FV --> C
```

## Labels

`screenLabel(screen)` in `packages/dashboard/src/data/derive.ts` splits the screen name (`<AREA> › <PART>`) into a chip and a main label. The side panel and tooltips use the full label, e.g. `Projects › Detail`.

| Screen name | Chip (small, muted) | Main label |
|---|---|---|
| Board › Dashboard | none | Board |
| Projects › Detail | Projects | Detail |
| Board overview (custom name) | none | Board overview |

> [!NOTE]
> A generic part (`dashboard`, `list`, `overview`, `page`, `screen`, `view`, `main`, `other`) or a part that repeats the area is dropped: the card shows the area only, so you never read "Board › Board".

Overlays (dialogs, menus, sheets) are not cards. They are badges inside their parent card, `+ <name>` with their visit count. The parent is the non-overlay screen the overlay was most often opened from, else the most visited screen of its area (`overlayParents`). Clicking a badge selects the overlay, and the side panel shows its screenshot and visits.

## Screens tab

| Element | Rule |
|---|---|
| Swimlane | One row per area, ordered by first reach |
| Position in a row | Depth from the start screen, by first reach (`layoutScreens`) |
| Solid edge | The tree edge that first reached a screen |
| Thin dashed edge | Every other transition, a **return**. Shown only on hover, focus or selection, or with **All transitions** |
| Number on a card | Visits |
| Amber dot | Needs review (an open uncertain pair) or never visited |

A return never adds a node. It is an edge to the card that is already on the map.

## Flows tab

The tab has two sections, findings first:

| Section | Lanes | Default |
|---|---|---|
| **Findings** | One per finding, filtered by the chips or the picker | Open, Confirmed + Filed |
| **Agent journeys (N)** | One per segment of an agent session: the session is cut at each `route_to`, so one lane = heading for one picked target. A segment that never leaves one screen is dropped | Collapsed. Run, agent and persona filters inside |

### Finding lanes

A finding's lane shows the direct path of its repro layer ([findings.md](../findings.md#shortest-repro-path)), with the layer badge in its head (a finding without one shows its status badge). `findingLane` in `components/map/flow-model.ts` builds it from the finding's `short` and `full` paths (`listFindingPaths`):

| Analysis | Lane shows | Under it |
|---|---|---|
| Done: Direct, Recorded or Inferred cause | The direct path; the head reads `direct path · <N> of <M> steps` | **Full path (M steps)**, collapsed. Opened, steps on the direct path stay bright and the rest are faded; hover or focus brightens them |
| Done: Cause not found | "Cause not found: no shorter path reproduced this bug. The full path below is the only known repro." | **Full path (M steps)**, collapsed |
| Not analysed yet, still running, or no analysis (suspect, in repro) | The finding's [status line](../findings.md#the-status-line); the head reads `direct path not computed yet` | **Full path (M steps)**, collapsed, when a path was recorded; otherwise the line adds "no repro path recorded yet" |

The full path is the analysis' full path, else the recorded `repro_path`. **Analyse** shows on a confirmed or filed finding that was not analysed yet (or whose analysis stopped with an error) and runs the `analyze_repro` finding action. **Open** goes to the finding.

### Filter chips and picker

| Row | Chips | Covers |
|---|---|---|
| Status | Confirmed, Filed, In repro, Not reproduced, Rejected | Filed includes `finished`. In repro: `suspect`, `repro_queued`, `repro_running`, `reproduced`. Not reproduced: `not_reproduced`, `unconfirmed`, `flaky`, `inconclusive`, `dropped`. Rejected: `rejected`, `rejected_at_gate`, `duplicate`, `known_limit` |
| Repro layer | Direct, Recorded, Inferred, Unexplained, Not analysed | Unexplained is "cause not found". Not analysed also covers a running analysis and findings that never got one |
| Repo | One per issue repo, plus `no issue` | Shown only when there are several |

Chips are multi-select: OR inside a row, AND across rows. **Any** clears a row. Each count is what that chip shows given the other rows; it ends in "+" while only the first page of a longer findings list is loaded.

The finding picker is a combobox. Type to filter by title or id; ↑ / ↓ move, Enter picks, Esc closes. It lists confirmed and filed findings first, then in repro, then suspect and merged, then dismissed, alphabetical inside each group. A picked finding overrides the chips until **Clear**.

### Loops

`laneSteps` collapses repeated steps on the same screen. When a later step returns to a screen already in the lane, it is a **loop**. `mergeLoops` keeps one arrow per target screen, drawn from the last return, with the number of returns:

| Loop target | Label |
|---|---|
| The first step | `↺ loop to start` |
| Any other step | `↺ back to <SCREEN> · step <N>` |
| Returned to 4 times | `↺×4 back to <SCREEN> · step <N>` |

Loops are curved arrows above the lane in the info colour, with a ↺ badge (↺×N) on the target step. `loopLevels` stacks overlapping arcs, capped at 4 levels. A lane draws at most 4 arrows at rest, the most frequent first (`capLoops`). The rest show while the lane is hovered or has keyboard focus, and "+N more loops" says how many.

## Review uncertain pairs

An **uncertain pair** is an observation that almost matched a known screen. The side list **Needs review** shows the open ones. **Review all (N)** opens them in the shared viewer (`components/viewer/`) in compare mode, one slide per pair:

| Side | Shows |
|---|---|
| Left | The known screen's thumbnail, its name and visits |
| Right | The observation under review, its overlay and the screen it is on now |
| Under the images | Similarity, agent, run and when it was seen |

| Decision | Keys | Swipe | Server call |
|---|---|---|---|
| Same screen | → | right | `resolveUncertainPair` `{ same: true }` (merges the screens) |
| Different screen | ← | left | `resolveUncertainPair` `{ same: false }` |
| Skip | ↓ or S | up | none, the pair stays open |
| Undo | Z | | `reopenUncertainPair` (undoes the merge or split) |

Each decision moves on to the next pair. After the last one, **All reviewed** shows the counts and can still undo. The pair list is frozen when the review opens, so a resolved pair leaving the open list doesn't shift the slides. The rules (which calls a change of decision needs, undo, counts) live in `components/map/review.ts`.

Two more ways into the viewer:

- Click a pair in the side list: the review opens at that pair.
- Click the thumbnail in the screen panel: every observation of that screen, one image per slide.

## Screen panel

The panel beside the map shows the selected screen. With an engine that serves the map's elements or revisits, it has up to three tabs:

| Tab | Shows |
|---|---|
| **Overview** | Name, screenshots, visits, routes in, findings, and **Merge with…**, **Split** and **Show steps** |
| **Elements** | The elements the engine knows on the screen. Pick one to see it outlined on the screen and where each part of its identity comes from (text on screen, agent description, visual fingerprint, nesting such as "icon in row"). It also shows what using it usually does ("Removes its row: 12 of 12"), its deviations, every use with its effect and confidence, and similar elements |
| **Revisits** | A later visit next to the visit before it, picked in **Revisit**. New elements are outlined on this visit, vanished ones on the last, changed ones on both. Each change names the earlier act that explains it |

A deviation is a lead: **Open lead** opens it in **Leads**. A use or an explaining act opens its step in the session player.

A change that no earlier act explains has a low confidence chip and the note **listed for review only**. It never becomes a lead or a finding.

Without an engine that serves elements or revisits, the tab is left out. With neither, the panel shows the overview alone.

The tab, the element and the revisit live in the URL:

```text
/map?screen=<SCREEN_ID>&tab=elements&element=<ELEMENT_ID>
/map?screen=<SCREEN_ID>&tab=revisits&revisit=<REVISIT_ID>
```

Selecting another screen clears `element` and `revisit`. Without `revisit`, the newest revisit shows.

### Panel width

Drag the handle between the map and the panel to give either more room. Or focus the handle (<kbd>Tab</kbd>) and use the keys:

| Key | Does |
|---|---|
| <kbd>←</kbd> / <kbd>→</kbd> | Widens / narrows the panel by 16 px (64 px with <kbd>Shift</kbd>) |
| <kbd>Home</kbd> / <kbd>End</kbd> | Narrowest / widest panel |
| <kbd>Enter</kbd> or a double click | Back to the default, 400 px |

The panel is at least 320 px wide, and the map keeps at least 360 px. The width is remembered in this browser. Below 900 px the panel sits under the map and the handle is hidden.

## Check it works

The fixture run covers both views, finding lanes in every analysis state, merged and capped loops, the chips and picker, the review pass, the screen panel's tabs, the panel width and all four themes:

```bash
pnpm --filter @roverqa/dashboard exec playwright test e2e/map-views.spec.ts e2e/flows.spec.ts e2e/map-review.spec.ts e2e/map-screen-detail.spec.ts
```

You should see every test pass. Unit tests: `test/map-views.test.ts` (labels, layout, loops), `test/flow-model.test.ts` (finding lanes, merged loops, chips, picker) `test/pair-review.test.ts` (review decisions and undo), `test/screen-detail-view.test.ts` (identity sources, revisit outlines, panel width) and `test/map-screen-detail.test.tsx` (which tabs show).

## Troubleshooting

| Problem | Fix |
|---|---|
| A card click doesn't select it | Don't put hover state into the React Flow node data: rebuilding nodes under a pressed button swallows the click. Hover only changes edges |
| An overlay shows as its own card | It has no parent: no transition from a non-overlay screen and no other screen in its area. It becomes a badge once one exists |
| No finding lanes | The chips hide them: the default is Confirmed + Filed. Click **Any** on a row, or pick the finding |
| **Agent journeys (0)** | No session steps for these filters. Clear the agent or persona filter, or pick another run |
| A finding lane shows no direct path | Its analysis hasn't run yet or found nothing shorter (**Cause not found**). The badge says which; the full path is under **Full path (N steps)** |
| One page shows as two screens | Matching, not drawing: see [screen-identity.md](screen-identity.md) |
| Undo in the review says "Couldn't save" | The pair was changed elsewhere (re-opened or recomputed). Close the review; the side list shows the current open pairs |
