---
id: QG5
title: "Type escapes are counted per package in production code"
status: active
superseded_by:
area: quality-gates-m1
---

## Decision

**Type escapes are counted per package in production code:** `any`, non-null `!`, `as` and `<T>` casts (`as const` is not one), `biome-ignore` and `@ts-ignore` / `@ts-expect-error` / `@ts-nocheck` comments, from the syntax tree (not text, so comments and strings don't count). Tests are left out. [`scripts/ci/escapes.mjs`]

## Reason

Each escape is a place the type checker can't help; a count per package is stable across moves within the package. Tests assert on known data, where `!` and casts are the clearest way to write it.
