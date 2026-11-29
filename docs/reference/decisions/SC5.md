---
id: SC5
title: "Element candidates and per-build element sets are kept in memory per project and updated from the rows added since the last read"
status: active
superseded_by:
area: control-scale-m1-hardening
---

## Decision

**Element candidates and per-build element sets are kept in memory per project and updated from the rows added since the last read.** Observations and element outcomes are append-only; a map rebuild or invalidation (`MapEngine.membershipEpoch`) starts the project's cache over. Code or tests that edit observation rows in place must call `map.invalidate`. [`control/src/steering/candidates.ts`]

## Reason

Every shortlist and every session brief parsed every observation's description in the project: about 0.6 s per call at 45k observations, while agents wait for it between steps.
