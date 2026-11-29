---
id: PS1
title: "Rows are typed per table; there is no untyped row type"
status: active
superseded_by:
area: control-persistence-m1-hardening
---

## Decision

**Rows are typed per table; there is no untyped row type.** Reads name the table's generated row (`RowOf<'jobs'>`), a `Pick` of it, or an inline shape for joins and aggregates; writers return `RowWrite<'t'>` (the columns they set). `row-types.gen.ts` is generated from the migrated schema (`PRAGMA table_info`) and `test/row-types.test.ts` fails when a migration changed a table without `pnpm --filter @roverqa/control gen:rows`. [`control/src/store/rows.ts`, `control/src/store/row-schema.ts`]

## Reason

A renamed or retyped column compiled and reached the API as `undefined`; now it is a type error where the row is read.
