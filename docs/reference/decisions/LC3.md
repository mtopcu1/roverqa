---
id: LC3
title: "`stopping` ends after `stop_grace_ms` + 2 min"
status: active
superseded_by:
area: m1-hardening-job-lifecycle
---

## Decision

**`stopping` ends after `stop_grace_ms` + 2 min**: the job fails with `agent did not stop within N s` and its agent and slot are freed. The time `job.stop` was sent is stored (`jobs.stop_requested_at`, migration 0023). An `assigned` job whose agent never connects is caught by the lost-agent sweep (LC1). [`control/src/runs/runs.ts enforceTimeouts`]

## Reason

An agent that heartbeats `busy` but never confirms a stop held its job, slot and run forever.
