---
id: QG6
title: "Production licences are checked against an allowlist"
status: active
superseded_by:
area: quality-gates-m1
---

## Decision

**Production licences are checked against an allowlist**: permissive licences, LGPL and MPL pass; GPL-only, third-party AGPL, SSPL, BUSL and missing or unknown licences fail. The list comes from `pnpm -r licenses list --prod`, which follows `pnpm-lock.yaml`; a package with wrong metadata is reviewed by hand and pinned to its version. It runs when a pull request changes dependencies. `NOTICE` stays hand-written: there is no generator to feed. [`scripts/ci/licences.mjs`, `scripts/ci/licence-policy.json`]

## Reason

Rover QA is AGPL with a commercial licence, so a dependency must allow both. pnpm already resolves the production graph from the lockfile, so no extra tool. Only platform packages for the runner's OS are installed, so other platforms' native binaries aren't checked.
