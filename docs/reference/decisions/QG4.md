---
id: QG4
title: "Size limits are 800 lines per file and 100 per function, in `packages/*/src`, checked by a script"
status: active
superseded_by:
area: quality-gates-m1
---

## Decision

**Size limits are 800 lines per file and 100 per function, in `packages/*/src`, checked by a script** that parses with `@babel/parser` (TypeScript 7 has no JavaScript compiler API). Offenders are keyed by file and by function name (`outer > inner`, `Class.method`, `callee(…)`); one that moves to another file under the same name and no larger is matched to its old entry. 10 files and 51 functions were over when it was added. Tests are left out. [`scripts/ci/size.mjs`]

## Reason

Biome's `noExcessiveLinesPerFunction` can only pass or fail, so existing offenders would need 51 `biome-ignore` comments; a script keeps their sizes, so "don't grow" is checkable. Keying by name keeps the baseline stable across unrelated edits and lets the ongoing file splits pass.
