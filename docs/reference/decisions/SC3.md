---
id: SC3
title: "History lookups are indexed"
status: active
superseded_by:
area: control-scale-m1-hardening
---

## Decision

**History lookups are indexed**: steps by run, usage records by job, findings by reporting session (and observations by session, SC1). [`migrations/0026_history_indexes.sql`]

## Reason

Run metrics, the run report and the usage caps scanned all project history on each call; inserts get slightly slower.
