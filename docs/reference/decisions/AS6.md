---
id: AS6
title: "A repro job counts vision failures with the same one guard"
status: active
superseded_by:
area: m1-hardening-agent-stops
---

## Decision

**A repro job counts vision failures with the same one guard.** Builds on AS5. A job makes one outage guard, and a repro job hands it on: the replay's checks, the attempt's browser and the brain-guided attempt all use it. The brain attempt keeps counting on the job's guard instead of starting its own count at zero. An outage ends the repro job `failed` with the reason, instead of `completed` with every attempt inconclusive. [`agent/src/job.ts`, `agent/src/repro/index.ts`, `agent/src/repro/runner.ts`, `agent/src/vision/outage.ts`]

## Reason

The repro path passed the raw vision caller on, so a dead endpoint turned each attempt into an inconclusive one and the job looked finished. The brain attempt built a second guard that could only stop itself.
