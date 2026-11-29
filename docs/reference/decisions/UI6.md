---
id: UI6
title: "The fixture adapter applies control's rules, not copies of them"
status: active
superseded_by:
area: dashboard-m1-hardening
---

## Decision

**The fixture adapter applies control's rules, not copies of them.** Finding actions are gated by `canTransition` (a refused one answers 409), and `updateProject` merges with control's own `mergePatch` (W1) and checks the result with `ProjectConfig`. Every call goes through the route's schemas as in control: params, query and body are parsed (an unknown key or a bad value is a 400 with its fields), and the answer is parsed with the response schema, so defaults are filled. The usage summary is still computed twice (dashboard `summarizeUsage`, control's SQL layer): one shared function needs a `packages/shared` change in its own PR. [`dashboard/src/data/fixtures.ts`]

## Reason

The demo and every e2e test accepted actions control refuses (retry on a filed finding) and dropped project fields on a partial save.
