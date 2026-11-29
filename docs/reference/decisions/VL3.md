---
id: VL3
title: "A Claude usage limit or bad token fails the job at once; a rate limit or overload is retried after a pause (15 s × failures in a row), then fails it"
status: active
superseded_by:
area: m1-hardening-verdicts-and-job-lifecycle
---

## Decision

**A Claude usage limit or bad token fails the job at once; a rate limit or overload is retried after a pause (15 s × failures in a row), then fails it.** Neither counts as an idle turn. [`agent/src/brain/runner.ts brainErrorKind`]

## Reason

A job cut short by a quota ended `completed`, which reads as a clean run with no bugs.
