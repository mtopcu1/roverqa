---
id: VL1
title: "Only a clear \"no\" is not reproduced"
status: active
superseded_by:
area: m1-hardening-verdicts-and-job-lifecycle
---

## Decision

**Only a clear "no" is not reproduced.** The symptom answer is normalised (case, quotes, trailing punctuation); anything else is `unclear` and the attempt is `inconclusive` ("vision answer unclear: …"). A reply cut off at the token limit, or one without a choice, is a vision error. [`agent/src/vision/checks.ts normalizeAnswer`, `agent/src/repro/runner.ts symptomOutcome`]

## Reason

An empty, garbled or truncated reply used to count as "no", a wrong verdict.
