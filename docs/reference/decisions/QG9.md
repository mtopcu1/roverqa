---
id: QG9
title: "Mutation scores are a per-file ratchet, and test changes re-run the gate"
status: active
superseded_by:
area: quality-gates-m1
---

## Decision

**Mutation scores are a per-file ratchet, and test changes re-run the gate.** After the nightly full run, each file's score must stay at or above its floor and within 2 points of the last passing night; otherwise the nightly fails and keeps the last passing scores, so it stays red until the tests are back. A file's floor is its entry in `stryker/floors.json`, or else its target's threshold. Four files that were already under 70 have floors at their scores on the day this started, so they may not go lower. A pull request that changes a target package's tests re-checks that target from the nightly's results, re-running only the mutants whose tests changed. [`stryker/ratchet.mjs`, `stryker/run.mjs`, `.github/workflows/mutation.yml`]

## Reason

The gate mutated only the changed source lines, so a pull request that deleted or loosened a test never ran it, and the nightly only produced a report that nobody had to read. Floors and a 2-point allowance catch a weakened test without failing on the small differences between runs (timeouts). Re-using the nightly's incremental results keeps a test-only check to the affected mutants instead of the whole target.
