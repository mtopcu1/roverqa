---
id: C5a
title: "Layout key"
status: active
superseded_by:
area: control-m1-w1
---

## Decision

**Layout key** = identity key + nav + regions + control labels, without title, counters or content. After the exact-key check, an observation whose layout key equals a same-key screen's canonical joins that screen (`exact_key`), whatever the embedding says. No layout key when the title is a visible tab, link or button label (the title names the screen) or the structure is thin (< 2 regions or < 2 control labels); those go through cosine and the grey zone as before. Maps built before the rule get a one-time merge at start: one ordinary merge correction per group, `created_by: system:layout-merge`, undoable. [`control/src/memory/identity.ts`, `control/src/map/state.ts`]

## Reason

A board filtered to another project has that project's name as its heading; the title pulled the embedding below the floor and split it into "Board › Dashboard (2)".
