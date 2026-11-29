---
id: VR1
title: "A throw after \"reproduced\" never strands the finding"
status: active
superseded_by:
area: m1-hardening-verification-recovery
---

## Decision

**A throw after "reproduced" never strands the finding.** The steps after it (dedupe, confirm, auto-file) run in a guard: a throw adds a history note ("confirmation step failed: …; the sweep retries it") and the finding stays `reproduced`; the sweep runs the steps again after 10 minutes. [`control/src/findings/flow.ts` `confirmReproduced`]

## Reason

An embedder outage left a 3/3-reproduced finding in `reproduced` for good, with only a log line. `reproduced` → `inconclusive` is not a transition, and the verdict was right.
