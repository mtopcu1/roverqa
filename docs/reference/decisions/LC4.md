---
id: LC4
title: "Rejections are stored"
status: active
superseded_by:
area: m1-hardening-job-lifecycle
---

## Decision

**Rejections are stored** (`job_rejections`, migration 0024). A rejected job is not offered to that agent again, also after a restart, and the queued job shows `rejected by N agents: <reason>`. Rejected by 3 different agents → `failed` (`rejected by every agent (3): <reason>`). `agent paused` doesn't count. [`control/src/runs/runs.ts onJobRejected`]

## Reason

A job that every agent rejects was requeued forever with no reason shown; after a restart the cycle started again.
