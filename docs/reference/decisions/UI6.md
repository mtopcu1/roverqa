---
id: UI6
title: "The fixture adapter applies control's rules, not copies of them"
status: active
superseded_by:
area: dashboard-m1-hardening
---

## Decision

**The fixture adapter applies control's rules, not copies of them.** Finding actions are gated by `canTransition` (a refused one answers 409), and `updateProject` merges with control's own `mergePatch` (W1) and checks the result with `ProjectConfig`. Every call goes through the route's schemas as in control: params, query and body are parsed (an unknown key or a bad value is a 400 with its fields), and the answer is parsed with the response schema, so defaults are filled. The usage summary is the shared `summarizeUsage` that control serves, so the demo's forecast and totals match control's. [`dashboard/src/data/fixtures.ts`]

## Reason

The demo and every e2e test accepted actions control refuses (retry on a filed finding) and dropped project fields on a partial save.
