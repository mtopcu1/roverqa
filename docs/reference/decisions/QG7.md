---
id: QG7
title: "OSV-Scanner checks `pnpm-lock.yaml`"
status: superseded
superseded_by: QG12
area: quality-gates-m1
---

## Decision

**OSV-Scanner checks `pnpm-lock.yaml`**: a pull request that changes dependencies fails on a high or critical vulnerability with a fixed version; nightly, the full report goes to the run summary and an artifact and never fails. The scanner is a release binary pinned by version and sha256; exceptions go in `osv-scanner.toml` with a reason and a date. [`scripts/ci/osv.mjs`, `.github/workflows/supply-chain.yml`]

## Reason

Failing only when there is a fix keeps the gate actionable. Running it only when dependencies change keeps an unrelated new advisory from turning every pull request red; the nightly run catches those.
