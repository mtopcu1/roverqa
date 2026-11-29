---
id: DD3
title: "Live events refresh views through a typed table, batched once a second"
status: active
superseded_by:
area: dashboard-data-layer-m1-hardening
---

## Decision

**Live events refresh views through a typed table, batched once a second.** `LIVE_AFFECTS` maps every live event type to the queries it makes stale, beside `AFFECTS` (DD1); an event that reports the same change as a dashboard write uses that write's entry, so a finding moved by issue sync refreshes what the user's own action refreshes. `applyLiveEvent` only patches what the payload carries (steps, the event's job, pipeline, hosts, health summary). The stale keys are collected and refetched together once per second (the 7-day usage summary every 30 s); only mounted queries refetch, a running refetch is kept rather than restarted, and a hidden tab waits until it is shown. Queries pass their abort signal to `fetch`. [`dashboard/src/data/freshness.ts`, `dashboard/src/data/live-refresh.ts`]

## Reason

Each event invalidated its queries at once: one Overview tab sent about 170 requests a second to control during a 60-agent run, and three tabs saturated it. The event table also drifted from `AFFECTS` with nothing to catch it.
