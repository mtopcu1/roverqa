---
id: QG9
title: "Biome warnings fail the lint"
status: active
superseded_by:
area: quality-gates-m1
---

## Decision

**Biome warnings fail the lint:** `pnpm lint` is `biome check --error-on-warnings .`, so an unused import or a stale `biome-ignore` fails `check` like an error. TypeScript also reports unused locals and switch cases that fall through (`noUnusedLocals`, `noFallthroughCasesInSwitch`). The CSS rule `noDescendingSpecificity` is off. [`package.json`, `biome.json`, `tsconfig.base.json`, `scripts/ci/test/lint.test.mjs`]

## Reason

Warnings that pass CI pile up: no one has to look at them. `noDescendingSpecificity` flags source order only. In every pair it flags, the more specific selector wins wherever it is written, and most pairs match different elements (`.seg button` and `.menu > button:hover`). Reordering 30 unrelated rules would change no rendering.
