---
id: SC2
title: "Prepared statements are cached per connection"
status: active
superseded_by:
area: control-scale-m1-hardening
---

## Decision

**Prepared statements are cached per connection**, keyed by SQL text, at most 1,000, least recently used dropped. A statement still running `.iterate()` is never handed out twice; callers never change a statement's mode. [`control/src/db/migrate.ts cacheStatements`]

## Reason

Preparing cost more CPU than running the statements: about 19% of control's CPU under load.
