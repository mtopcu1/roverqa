---
id: QG2
title: "Package boundaries are checked by dependency-cruiser"
status: active
superseded_by:
area: quality-gates-m1
---

## Decision

**Package boundaries are checked by dependency-cruiser:** no new import cycle; the dashboard never imports control, agent or host; agent and host never import control; a package imports only itself and `@roverqa/shared`; no relative path into another package. Type-only imports count. Runs through `pnpm dlx` with TypeScript 5.9 beside it, because TypeScript 7 has no JavaScript compiler API to parse with. What existed when the gate was added is baselined in `depcruise-known.json`: 18 cycles (control's HTTP layer, one each in agent and dashboard) and the e2e scale bench's relative imports of control. The dashboard's dynamic import of control's repro PDF builder, baselined at first, is gone (UI14). [`.dependency-cruiser.cjs`]

## Reason

Packages talk over the contract in `packages/shared`; an import across them couples their builds and releases without a sign in review.
