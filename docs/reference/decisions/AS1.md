---
id: AS1
title: "A stop always ends a repro job"
status: active
superseded_by:
area: m1-hardening-agent-stops
---

## Decision

**A stop always ends a repro job.** `job.stop` reaches the brain runner of a repro attempt too. If the repro still hasn't returned when the stop grace is over, the agent sends `job.status failed` ("the repro did not stop within N s") and the job ends there. [`agent/src/job.ts`, `agent/src/repro/index.ts`]

## Reason

A browser call stuck on a modal or a hung brain call never returns. The job then stayed `running` and the agent kept heartbeating it as busy.
