---
id: UI7
title: "A run's number is the same on every page and in its issue"
status: active
superseded_by:
area: dashboard-m1-hardening
---

## Decision

**A run's number is the same on every page and in its issue.** The dashboard numbers a run `page.total` minus its position in the newest-first first page of `listRuns`, which is how control numbers it for issues (count of runs created up to it). Runs are never deleted, so a number never changes. A run outside that page has no known number: the view says **Run** without one, never **Run #0**. A count taken from the first page of a longer list ends in **+** (Overview's open findings, the Flows chips). A `Run.number` contract field would remove the derivation; it needs a `packages/shared` change in its own PR. [`dashboard/src/data/run-number.ts runNumber`, `pageCount`]

## Reason

Views load 1, 100, 200 or 500 runs; numbering by position in the loaded page gave the same run different numbers past 100 runs. A link to a run past the 200 the replay loads was titled **Run #0**, and Overview and Flows counted findings from one page as if it were all of them.
