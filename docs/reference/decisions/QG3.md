---
id: QG3
title: "Duplication is measured by jscpd"
status: active
superseded_by:
area: quality-gates-m1
---

## Decision

**Duplication is measured by jscpd** on `packages/*/src` (12 lines, 90 tokens; tests and the dashboard's sample-data module left out). The baseline counts clones and duplicated lines: 1 clone of 13 lines when it was added. [`.jscpd.json`, `scripts/ci/duplication.mjs`]

## Reason

A count is stable across unrelated edits (line numbers are not); a longer copy of an existing clone fails as well as a new one.
