---
id: LC2
title: "One end-of-job step in `Runs`"
status: active
superseded_by:
area: m1-hardening-job-lifecycle
---

## Decision

**One end-of-job step in `Runs`.** Every way a job ends (agent status, cannot assign, failed on rejection, cancelled while queued) frees the agent, releases the host slot and claims, and ends the run when its last job ends. The run's stop reason (`timeout`, `manual_stop`, `usage_cap`) is stored on the run row (migration 0022). The `job.assign` outbox row is written inside the assignment transaction. [`control/src/runs/runs.ts endJob`]

## Reason

Paths that skipped a step left runs `queued`/`running` forever, or an agent `busy` with a job it never got; the stop reason was lost on a restart.
