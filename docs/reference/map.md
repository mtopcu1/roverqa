# Map provider

The map sits behind one interface, `MapProvider`. Everything outside the map talks to it, so a different map engine can replace today's with one switch. For contributors and coding agents changing the map or plugging in another engine. How screens are matched is in [screen-identity.md](screen-identity.md); the records are in [data-model.md](data-model.md).

The code: `control/src/map/provider.ts` (the interface and `DefaultMapProvider`), `control/src/map/views.ts` (the HTTP read views).

## Who calls it

```mermaid
flowchart LR
  subgraph Consumers
    WS["agent hub<br/>observation, step, element.outcome, route.edge_broken"]
    RPC["agent RPCs<br/>screen.*, memory.*, steer.*, claim.*"]
    HTTP["HTTP map routes<br/>getMap, getScreen, corrections, pairs, rebuild"]
    CLI["control start, rebuild-map"]
    REPRO["repro paths<br/>(route)"]
  end
  Consumers --> P[MapProvider]
  P --> D[DefaultMapProvider]
  D --> E["MapEngine<br/>identity, derived map, corrections, rebuilds"]
  D --> M["Memory<br/>recall, find screen, route, claims"]
  D --> S["Steering<br/>shortlist, pick, outcomes, broken edges, run metrics"]
  D --> V["MapViews<br/>HTTP read views"]
```

`ctl.map` (the engine) and `ctl.memory` are the default provider's parts. Only the provider, the demo seed and tests reach into them; `test/map-provider.test.ts` fails when other code does.

## The interface

| Part | Methods | Today | Consumers |
|---|---|---|---|
| `MapIdentity` | `identify`, `resolveGreyZone`, `onStep` | `MapEngine` | agent hub, `screen.identify`, `screen.resolve_grey_zone` |
| `MapReads` | `version`, `derivation`, `screens`, `snapshot`, `screen`, `observations` | `MapEngine`, `MapViews` | HTTP map routes, live stream |
| `MapEditing` | `corrections`, `createCorrection`, `undoCorrection`, `uncertainPairs`, `resolvePair`, `reopenPair`, `rebuild` | `MapEngine`, `MapViews` | HTTP map routes |
| `MapRoutes` | `route`, `startScreen`, `recordEdgeBroken` | `Memory`, `Steering` | `memory.route`, repro paths, `route.edge_broken` |
| `MapSteeringFeed` | `shortlist`, `pick`, `vocabulary`, `brief`, `recordOutcome` | `Steering` | `steer.*`, `memory.vocabulary`, `element.outcome`, session briefing |
| `MapRecall` | `recall`, `findScreen`, `activeClaims`, `acquireClaim`, `renewClaim`, `releaseClaim`, `releaseJobClaims` | `Memory`, `Steering` | `memory.*`, `claim.*`, session briefing, job end |
| `MapCoverage` | `runMetrics` | `Steering` | run report |
| `MapMaintenance` | `startupMaintenance`, `mergeDuplicates`, `close` | `MapEngine` | `control start`, `rebuild-map`, shutdown |

> [!NOTE]
> `DefaultMapProvider` only delegates. A change in map behaviour belongs in the engine, memory or steering, not in the provider.

## Startup maintenance

At boot, once the embedder is warm, control runs the map's one-off upgrades: identity v3 duplicate merges, identity key re-derivation, layout-variant merges ([screen-identity.md](screen-identity.md#existing-maps)). Each step logs its own error and the next still runs.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `map-provider.test.ts` lists a file that calls `ctl.map` or `memory.steering` | Call the matching `MapProvider` method instead; add one if it's missing |
| A new RPC or route needs map data | Add a method to the matching part of `MapProvider` and implement it in `DefaultMapProvider` |
