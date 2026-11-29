---
id: LC5
title: "Repro jobs have a deadline of 60 min"
status: active
superseded_by:
area: m1-hardening-job-lifecycle
---

## Decision

**Repro jobs have a deadline of 60 min** from their start. At the deadline control sends `job.stop`; the job ends with `repro timed out after 60 min (<agent detail>)`, and its layer counts it like a lost job (`inconclusive`, retried). An agent that doesn't stop is caught by LC3. [`control/src/runs/runs.ts deadline`]

## Reason

A hung browser, brain or vision call held the finding in `repro_running` and the agent forever.
