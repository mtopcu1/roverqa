---
id: DD1
title: "One table says which views a write makes stale"
status: active
superseded_by:
area: dashboard-data-layer-m1-hardening
---

## Decision

**One table says which views a write makes stale.** `AFFECTS` maps every write route to the queries it changes; `useM(op)` and the hand-rolled mutations read it, and a write route without an entry is a type error and a failing test. [`dashboard/src/data/freshness.ts`]

## Reason

Each page listed its own queries, so the same save refreshed different views on different pages, and a fix landed in one place only.
