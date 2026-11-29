---
id: UI4
title: "One table says what each finding status means in the dashboard"
status: active
superseded_by:
area: dashboard-m1-hardening
---

## Decision

**One table says what each finding status means in the dashboard.** `FINDING_STATUS_VIEW` is a `Record<FindingStatus, …>` with the Findings group and the Map chip, so a new contract status fails the typecheck. The Findings chips, the Map chips and the picker order read from it. Retry, Reject and File come from `canTransition`; Known limit stays suspect-only (a filed finding gets there through its issue label). [`dashboard/src/data/finding-status.ts`]

## Reason

Copies of the rules drifted: an inconclusive finding had no Retry or Reject and showed as "Rejected" on the Map.
