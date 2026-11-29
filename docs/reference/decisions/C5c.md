---
id: C5c
title: "Review queue"
status: active
superseded_by:
area: control-m1-w1
---

## Decision

**Review queue** (identity v3): never a self-pair, one open pair per pair of screens, none once the user decided that pair of screens; resolved pairs stay for history and reopen. [`control/src/map/engine.ts` `writePair`]

## Reason

The queue asked "X vs X" for every grey-zone observation the vision check had already answered.
