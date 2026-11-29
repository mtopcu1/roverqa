---
id: UI6
title: "The fixture adapter applies control's rules, not copies of them"
status: active
superseded_by:
area: dashboard-m1-hardening
---

## Decision

**The fixture adapter applies control's rules, not copies of them.** Finding actions are gated by `canTransition` (a refused one answers 409), and `updateProject` deep-merges like control (W1); a test checks the merge against control's own `deepMerge`. The usage summary is still computed twice (dashboard `summarizeUsage`, control's SQL layer): one shared function needs a `packages/shared` change in its own PR. [`dashboard/src/data/fixtures.ts`, `data/merge.ts`]

## Reason

The demo and every e2e test accepted actions control refuses (retry on a filed finding) and dropped project fields on a partial save.
