---
id: MG1
title: "A pending migration that sorts before an applied one stops control at start"
status: active
superseded_by:
area: control-migrations-m1-hardening
---

## Decision

**A pending migration that sorts before an applied one stops control at start.** The error names the file and the applied one it sorts before; nothing is applied. A migration may run out of order only if its first lines say `-- order-independent: <why>`; the shipped files that share a number with another (`0003_findings_flow`, `0003_hosts`, `0012_app_instances`, `0015_run_file_issues`) carry it, so databases that ran them in either order still upgrade. [`control/src/db/migrate.ts migrate`]

## Reason

A late-merged migration with an old number ran after newer ones on upgraded databases but in number order on fresh ones, so the two could end with different schemas without a sign.
