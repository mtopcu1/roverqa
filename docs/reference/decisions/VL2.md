---
id: VL2
title: "A brain-guided repro attempt counts only after `done(completed)`"
status: active
superseded_by:
area: m1-hardening-verdicts-and-job-lifecycle
---

## Decision

**A brain-guided repro attempt counts only after `done(completed)`.** `gave_up`, `blocked`, a timeout or going idle end the attempt `inconclusive`. [`agent/src/repro/index.ts brainRepro`]

## Reason

The screen a brain stopped on was judged even when it never reached the trigger.
