---
id: LC1
title: "At startup every agent is `offline` until it reconnects"
status: active
superseded_by:
area: m1-hardening-job-lifecycle
---

## Decision

**At startup every agent is `offline` until it reconnects**; one without a heartbeat gets "now". The lost-agent sweep also counts an agent with no heartbeat from its job's start. [`control/src/ws/hub.ts markAllOffline`, `control/src/runs/app-instances.ts sweep`]

## Reason

After a crash the rows still said `busy`: jobs and runs of an agent that never came back stayed `running` forever.
