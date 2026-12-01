# Map provider

The map sits behind one interface, `MapProvider`. Everything outside the map talks to it, so a different map engine can replace today's with one option (`ControlOptions.mapProvider`). For contributors and coding agents changing the map or plugging in another engine. How screens are matched is in [screen-identity.md](screen-identity.md); the records are in [data-model.md](data-model.md).

The code: `control/src/map/provider.ts` (the interface and `DefaultMapProvider`), `control/src/map/views.ts` (the HTTP read views), `control/src/map/lookups.ts` (point reads for findings and reports), `control/src/map/screen-ids.ts` (retired screen ids).

## Who calls it

```mermaid
flowchart LR
  subgraph Consumers
    WS["agent hub<br/>observation, step, element.outcome, route.edge_broken"]
    RPC["agent RPCs<br/>screen.*, memory.*, steer.*, claim.*"]
    HTTP["HTTP map routes<br/>getMap, getScreen, corrections, pairs, rebuild"]
    CLI["control start, rebuild-map"]
    REPRO["repro paths<br/>(route)"]
    FIND["findings and reports<br/>dedupe, issue text, repro PDF, run report, run metrics"]
  end
  Consumers --> P[MapProvider]
  P --> D[DefaultMapProvider]
  D --> E["MapEngine<br/>identity, derived map, corrections, rebuilds"]
  D --> M["Memory<br/>recall, find screen, route, claims"]
  D --> S["Steering<br/>shortlist, pick, outcomes, broken edges, run metrics"]
  D --> V["MapViews<br/>HTTP read views"]
  D --> L["MapLookupsSql<br/>point reads"]
```

`ctl.map` (the engine) and `ctl.memory` are the default provider's parts. Only the provider, the demo seed and tests reach into them. `test/map-provider.test.ts` fails when other code does, or when code outside `map/`, `memory/`, `steering/` and the engine's map provider (`engine/map*.ts`) queries a map table (`screens`, `observations`, `flows` and the rest).

## The interface

| Part | Methods | Today | Consumers |
|---|---|---|---|
| `MapIdentity` | `identify`, `resolveGreyZone`, `onStep`, `sameArea`, `screenName` | `MapEngine`, shared identity rule | agent hub, `screen.identify`, `screen.resolve_grey_zone`, claims, recall, steering brake |
| `MapReads` | `version`, `derivation`, `screens`, `snapshot`, `screen`, `observations` | `MapEngine`, `MapViews` | HTTP map routes, live stream, run metrics |
| `MapLookups` | `screensById`, `screensWithKey`, `screenThumbnails`, `sessionCoverage`, `observationScene`, `phashOf` | `MapLookupsSql` | dedupe, storing a suspect, issue text, repro PDF, repro analysis, run report |
| `MapEditing` | `corrections`, `createCorrection`, `undoCorrection`, `uncertainPairs`, `resolvePair`, `reopenPair`, `rebuild` | `MapEngine`, `MapViews` | HTTP map routes |
| `MapRoutes` | `route`, `startScreen`, `recordEdgeBroken`, `resolveScreenId` | `Memory`, `Steering`, `ScreenIds` | `memory.route`, repro paths, `route.edge_broken` |
| `MapSteeringFeed` | `shortlist`, `pick`, `vocabulary`, `brief`, `recordOutcome` | `Steering` | `steer.*`, `memory.vocabulary`, `element.outcome`, session briefing |
| `MapRecall` | `recall`, `findScreen`, `activeClaims`, `acquireClaim`, `renewClaim`, `releaseClaim`, `releaseJobClaims` | `Memory`, `Steering` | `memory.*`, `claim.*`, session briefing (`Runs`), job end |
| `MapCoverage` | `runMetrics` | `Steering` | run report |
| `MapMaintenance` | `startupMaintenance`, `mergeDuplicates`, `close` | `MapEngine` | `control start`, `rebuild-map`, shutdown |

## One identity rule

Every area comparison uses `sameArea` and every screen name comes from `screenName` (both in `shared/src/identity.ts`, see [screen-identity.md](screen-identity.md#normalised-names)). Control's claims, recall, `find_screen`, the steering brake and mission areas use them, and so does the agent: its "move on" check and the name it shows while control is offline. The name format `Area › Kind [› overlay]` is fixed, because agent steering reads the area back from it.

| Test | Fails when |
|---|---|
| `control/test/area-rule.test.ts` | control or the agent compares areas or builds names its own way |
| `agent/test/identity-parity.test.ts` | the agent's offline name or brake area differs from the map's |

> [!NOTE]
> `DefaultMapProvider` only delegates. A change in map behaviour belongs in the engine, memory or steering, not in the provider.

## Sync reads

Reads return values, not Promises. Control reads the map inside its own SQLite transactions (storing a suspect, moving a finding, ending a run), and a better-sqlite3 transaction can't wait for a Promise. Calls that may do slow work already return Promises: `identify`, `onStep`, `findScreen`, corrections, pair reviews and rebuilds.

An engine in another process keeps a local snapshot that control can read synchronously. It doesn't make a network call for each read. The simplest snapshot is control's own map tables: the provider delegates its reads to `fallback`, the default provider over those tables, and keeps them in sync.

## Use another map

Registration only: no loader, no setting.

1. Implement `MapProvider`. Answer reads from your local snapshot, or delegate them to `deps.fallback`.

   ```ts
   import type { MapProvider, MapProviderDeps } from './map/provider.js';
   export function <MAP_NAME>(deps: MapProviderDeps): MapProvider { /* … */ }
   ```

2. Pass it to `Control`.

   ```ts
   const ctl = new Control({ mapProvider: (deps) => <MAP_NAME>(deps), mapMaintenanceOnStart: false });
   ```

   Control closes `deps.fallback` itself. Your provider's `close` closes only what it opened.

3. Check it: the boundary tests replace the provider and look for map reads that skip it.

   ```bash
   pnpm --filter @roverqa/control exec vitest run test/map-provider.test.ts
   ```

## The engine's map

With an engine enabled (`engine.enabled`, [engine-contract.md](engine-contract.md#settings)) that offers the `map` capability in its hello, the engine serves the map. `EngineMapProvider` (`control/src/engine/map.ts`) is control's provider either way: while the engine is off, or doesn't offer `map` (an older engine), every call goes to the default provider, so nothing changes. The **Engine** health row then says `Control keeps its own map`.

> [!NOTE]
> Right after control starts, its own map serves until the first hello answers (a few seconds). Control asks the engine again every 5 minutes, so an engine that starts or stops offering `map` switches the map over within 5 minutes, without a restart.

```mermaid
flowchart LR
  C["every map consumer"] --> P[EngineMapProvider]
  P -- "engine off, or no map capability" --> D[DefaultMapProvider]
  P -- "engine on: reads" --> S["engine map store<br/>engine_map_state, engine_screens"]
  P -- "engine on: raw records" --> D
  S -- "GET /map/snapshot<br/>every 2 s when stale" --> E[(engine)]
  P -- "identify, find screen,<br/>broken edges" --> E
  P -- "POST /map/steering" --> E
```

| Consumer | With the engine on |
|---|---|
| Map reads (`screens`, `snapshot`, `version`), dashboard map views | The engine's map as last read (`GET /map/snapshot`), from memory and `engine_map_state` |
| Screen detail, observation list | Control's raw observations, under the engine screen each one is on (`engine_screen_ids`) |
| `screen.identify` | Stored raw by control, then `POST /map/observations`; the answer carries the engine's screen id |
| `steer.shortlist` | The engine's steering feed (`POST /map/steering`), read per project in the background. An engine without the `steering` capability: control's steering over the engine's screens |
| `steer.pick`, claims, brief, run metrics | Control's steering over the engine's screens (`engine_screens`) |
| `memory.route` | Shortest path over the engine's transitions, from its `start_screen_id`; broken edges avoided |
| `memory.recall`, `memory.find_screen` | The engine's map; find screen asks the engine (`POST /map/find-screen`) |
| Findings dedupe, issue text, repro PDF, run coverage | The engine's screens, by id or key |
| Corrections, grey-zone reviews, merges | Off: they answer `conflict` (`map edits are off while it is enabled`) |
| **Re-run matching** on the Map page | Hidden: the snapshot says `derived_by: engine`, and only control's own map can be matched again |
| Startup maintenance | Off: control logs `map maintenance skipped: the engine serves the map` |

Control keeps storing every observation, step, element outcome and broken edge as before. Its own map keeps deriving from them, so turning the engine off loses nothing.

### Ids

The engine names screens in its own ids. `engine_screen_ids` (migration 0036) records the engine screen of every observation control sent it, and `resolveScreenId` uses it:

- An engine screen id resolves to itself.
- Control's own screen id (in a step, a finding or a repro path from before the switch) resolves to the engine screen most of its observations are on.

Observations stored before the switch go to the engine in the background, 50 every 2 s, oldest first, so every old id resolves once they are sent.

### Check it works

1. Enable the engine ([engine-contract.md](engine-contract.md#settings)) and restart control.
2. Open the dashboard's **Map** page for a project. The screens are the engine's.
3. Look for the backfill in control's log (bash, in the repo):

   ```bash
   docker compose -f deploy/docker-compose.yml logs control | grep "engine map"
   ```

   You see `engine map: observations sent` until `left` reaches 0.

## Screen-id mapping

A screen id is a hash of the observation the screen was created from. A merge, a split or a rebuild that picks another first observation retires the id. Raw records keep it: steps, findings' repro paths, broken edges, shortlists, picks and claims. Control resolves those ids when it reads them, so they never have to be rewritten.

```mermaid
flowchart LR
  OLD["retired screen id<br/>(in a step, repro path, pick)"] --> A["screen_id_aliases<br/>old id → observation"]
  A --> M["screen_members<br/>observation → screen today"]
  M --> NEW[today's screen id]
```

| Piece | Kind | What it holds |
|---|---|---|
| `screen_id_aliases` | table (migration 0033) | The screen id each observation would give (`old_id`), and that observation. Control fills it on the first lookup that misses (SQLite can't hash), which is also the backfill for older data |
| `screen_id_map` | view | `old_id`, `new_id`, `via_observation_id`: the alias joined to today's membership, so it stays right after every rebuild |
| `edge_breaks.via_step_id` | column | A step that traversed the broken edge, so the break follows the edge to today's transition |
| `MapProvider.resolveScreenId` | method | Today's id, or null when the map never had it |

What resolves on read today:

| Reader | Stale id it resolves |
|---|---|
| `memory.route` (repro paths, `route_to`) | `from_screen_id`, `to_screen_id` |
| `brokenEdges` (routes avoid broken edges) | the edge's transition |
| `steer.pick` | the shortlist target's or override's screen, the shortlist's screen, other agents' target claims |
| frontier target claims | the claimed target's screen |

Resolving on read, rather than rewriting the JSON columns in one migration, keeps the raw tables raw. A rewrite would also go stale again at the next rebuild.

## Startup maintenance

At boot, once the embedder is warm, control runs the map's one-off upgrades: identity v3 duplicate merges, identity key re-derivation, layout-variant merges ([screen-identity.md](screen-identity.md#existing-maps)). Each step logs its own error and the next still runs.

| `ROVERQA_MAP_STARTUP_MAINTENANCE` | Effect |
|---|---|
| unset or `on` | Runs the upgrades (default) |
| `off` | Skips them; control logs `map startup maintenance is off` |

Turn it off when another engine owns the map: the default engine must not rewrite a map it no longer serves.

1. Add this line to `deploy/.env`:

   ```bash
   ROVERQA_MAP_STARTUP_MAINTENANCE=off
   ```

2. Restart control (bash, in the repo; use the compose file you started with):

   ```bash
   docker compose -f deploy/docker-compose.yml up -d control
   ```

3. Check it works:

   ```bash
   docker compose -f deploy/docker-compose.yml logs control | grep "map startup maintenance"
   ```

   You see `map startup maintenance is off`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `ROVERQA_MAP_STARTUP_MAINTENANCE must be on or off` at start | Set it to `on` or `off`, or unset it |
| `map-provider.test.ts` lists a file that calls `ctl.map` or `memory.steering` | Call the matching `MapProvider` method instead; add one if it's missing |
| `map-provider.test.ts` lists a line that queries `screens`, `observations` or another map table | Read it through `MapLookups`; add a method to `MapLookupsSql` if none fits |
| `screen … not found` for a screen id stored before a rebuild | Resolve it with `MapProvider.resolveScreenId` before the lookup |
| `resolveScreenId` returns null for an id a record holds | The id never came from this map, for example a demo fixture id. Rebuild the map |
| A new RPC or route needs map data | Add a method to the matching part of `MapProvider`, and implement it in `DefaultMapProvider` and `EngineMapProvider` |
| The map stays control's own with the engine on | The **Engine** health row says `Control keeps its own map`: the engine doesn't offer the `map` capability. Upgrade the engine |
| Map page empty right after enabling the engine | The engine's map is read every 2 s. Wait for `engine map: observations sent` to reach `left: 0` |
| `engine map: snapshot read failed` in the log | The engine doesn't answer `GET /map/snapshot`. Check the **Engine** health row. Reads keep serving the last map |
| Agents fail with `the engine could not identify the screen` | The engine is enabled but doesn't answer. Check the **Engine** health row, or turn the engine off |
| `map edits are off while it is enabled` | The engine serves the map. Edit it in the engine, or turn the engine off |
