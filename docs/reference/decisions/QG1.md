---
id: QG1
title: "Quality gates are ratchets with committed baselines"
status: active
superseded_by:
area: quality-gates-m1
---

## Decision

**Quality gates are ratchets with committed baselines.** Each gate measures today's code, compares it with a file under `scripts/ci/baselines/` and fails only when a pull request makes it worse; better numbers pass and the baseline is lowered in the same pull request. The fast gates run in the `gates` job beside `check` on every pull request, with no secrets. [`.github/workflows/ci.yml`, `scripts/ci/`]

## Reason

Nothing fails on existing code, so no big cleanup is needed first, and quality can't drift back. A raised baseline shows up in the diff and has to be explained.
