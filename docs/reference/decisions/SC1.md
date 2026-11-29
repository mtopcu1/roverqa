---
id: SC1
title: "Run steering metrics run a fixed number of queries and are cached per run for 5 s"
status: active
superseded_by:
area: control-scale-m1-hardening
---

## Decision

**Run steering metrics run a fixed number of queries and are cached per run for 5 s.** `GET /runs/{id}` serves `run.steering` from that cache; the counts are grouped by job instead of queried per job, and observations are indexed by session. [`control/src/steering/steering.ts runMetrics`, `migrations/0025_observations_session_index.sql`]

## Reason

The dashboard refetches the run on every job change, and each refetch recomputed the metrics with several queries per job over unindexed observations: a large run blocked control for seconds to minutes.
