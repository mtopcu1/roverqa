---
id: SC7
title: "Usage reports trigger at most one dispatch pass per 250 ms, and the usage caps count vision calls incrementally"
status: active
superseded_by:
area: control-scale-m1-hardening
---

## Decision

**Usage reports trigger at most one dispatch pass per 250 ms, and the usage caps count vision calls incrementally.** A usage report checks only the vision-call caps, from counters that read the usage rows added since the last pass; limit samples still tick at once. A dispatch pass with no idle agent and no free host slot does not read the queue, and reads it with one query otherwise. [`control/src/usage/caps.ts visionCounts`, `control/src/runs/dispatcher.ts Dispatcher.soon`, `migrations/0027_usage_source_time.sql`]

## Reason

Every usage report (about two per agent step) ran a full dispatch pass: one query per queued job, plus cap measures that scanned all usage history. Dispatch after a usage report can now start up to 250 ms later.
