---
id: QG8
title: "Semgrep OSS runs nightly"
status: active
superseded_by:
area: quality-gates-m1
---

## Decision

**Semgrep OSS runs nightly** with `p/typescript`, `p/nodejsscan` and `p/secrets`, and uploads SARIF to code scanning under its own category; it never fails the run. It is installed from PyPI at a pinned version. CodeQL's default setup stays as it is. [`.github/workflows/semgrep.yml`]

## Reason

A full scan with registry rules is too slow and noisy for every pull request; code scanning already tracks, deduplicates and dismisses findings. Semgrep's Node rules (`nodejsscan`) and secret patterns cover ground CodeQL's default queries don't; gitleaks still scans each pull request for secrets.
