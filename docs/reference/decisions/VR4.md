---
id: VR4
title: "The end of a repro job is handled all or nothing"
status: active
superseded_by:
area: m1-hardening-verification-recovery
---

## Decision

**The end of a repro job is handled all or nothing.** Marking a layer job handled, the analysis it changes and the verdict it reaches are one transaction; its bus events, scheduler tick and issue update run after the commit. A throw rolls it all back, so reconcile handles the job again. A verification that keeps failing there ends `inconclusive` with the error ("verification failed: handling the end of repro job … failed: …") instead of "verification lost", and its analysis is closed with it. [`control/src/findings/repro-layers.ts settle`, `flow.ts reconcile`]

## Reason

The job was marked handled before the verdict was stored: one throw after that left the analysis "running" for good and reported a code error as a lost job.
