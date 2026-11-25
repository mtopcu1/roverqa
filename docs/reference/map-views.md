# Map views

How the dashboard's **Map** page draws the screen map: the two tabs, the label rules, how loops are found and the review of uncertain pairs. For contributors changing the map UI.

The data behind it is the derived layer in [data-model.md](data-model.md). How observations become screens is in [screen-identity.md](screen-identity.md).

## The two tabs

| Tab | Shows | Use it to answer |
|---|---|---|
| **Screens** | One card per distinct screen, one swimlane per area | What does the app look like, and how is it connected? |
| **Flows** | One lane per tested flow, start on the left | Which way did the agents (or a repro) go, and where did they loop? |

The tab, the selected screen and the Flows filters live in the URL, so every view can be linked:

```text
/map?view=flows&run=<RUN_ID>&agent=<AGENT_ID>&persona=<PERSONA_ID>&finding=<FINDING_ID>&screen=<SCREEN_ID>
```

- `<FINDING_ID>`: shows only that finding's repro lane and the journey that reported it. This is the link target for "show the repro flow".

```mermaid
flowchart LR
  M["getMap<br/>screens + transitions"] --> D["derive.ts"]
  S["session steps<br/>(Flows only)"] --> D
  F["findings<br/>(repro paths)"] --> D
  D --> SV["ScreensView<br/>layoutScreens"]
  D --> FV["FlowsView<br/>journeyLanes, reproLane"]
  SV --> C["ScreenCard"]
  FV --> C
```

## Labels

`screenLabel(screen)` in `packages/dashboard/src/data/derive.ts` splits the screen name (`<AREA> › <PART>`) into a chip and a main label. The side panel and tooltips use the full label, e.g. `Projects · Detail`.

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

A **flow** is one of:

| Kind | Source | Cut |
|---|---|---|
| Journey | One agent session's steps | At each `route_to`, so one lane = heading for one picked target |
| Repro | A finding's `repro_path` | The whole path |

`laneSteps` collapses repeated steps on the same screen. When a later step returns to a screen already in the lane, it is a **loop**:

| Loop target | Label |
|---|---|
| The first step | `loop to start` |
| Any other step | `back to <SCREEN> · step <N>` |

Loops are drawn as curved arrows above the lane in the info colour, with a ↺ badge on the target step. `loopLevels` stacks overlapping arcs, capped at 4 levels.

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

## Check it works

The fixture run covers both views, a loop, the review pass and all four themes:

```bash
pnpm --filter @roverqa/dashboard exec playwright test e2e/map-views.spec.ts e2e/map-review.spec.ts
```

You should see every test pass. Unit tests: `test/map-views.test.ts` (labels, layout, loops) and `test/pair-review.test.ts` (review decisions and undo).

## Troubleshooting

| Problem | Fix |
|---|---|
| A card click doesn't select it | Don't put hover state into the React Flow node data: rebuilding nodes under a pressed button swallows the click. Hover only changes edges |
| An overlay shows as its own card | It has no parent: no transition from a non-overlay screen and no other screen in its area. It becomes a badge once one exists |
| Flows tab is empty | No session steps for these filters. Clear the agent or persona filter, or pick another run |
| One page shows as two screens | Matching, not drawing: see [screen-identity.md](screen-identity.md) |
| Undo in the review says "Couldn't save" | The pair was changed elsewhere (re-opened or recomputed). Close the review; the side list shows the current open pairs |
