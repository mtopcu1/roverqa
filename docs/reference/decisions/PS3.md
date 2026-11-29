---
id: PS3
title: "Still open (M2): repository modules per table group"
status: active
superseded_by:
area: control-persistence-m1-hardening
---

## Decision

**Still open (M2): repository modules per table group.** `one<T>`/`all<T>` still trust `T` at run time (no row validation). SQL against a table is still spread out: `jobs` in 17 files, `findings` in 16, `screens` in 12; steering (30 statements), the HTTP handlers (17) and the health checks (3) still query directly. The target is a job-and-run module, a findings module and a map read model that own their tables, with handlers, steering and health calling them; the map engine keeps its own SQL behind its interface.

## Reason

Moving the statements is a larger change across files other work is also editing; the types above make that move checkable.
