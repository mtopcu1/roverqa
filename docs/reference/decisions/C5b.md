---
id: C5b
title: "Layout signature"
status: active
superseded_by:
area: control-m1-w1
---

## Decision

**Layout signature** (identity v3): control computes a 48 × 30 edge-density grid of each observation's screenshot (`observation_visuals`), theme- and contrast-independent. Same area + layout similarity ≥ `visual_match_threshold` = same page with other data (another kind: halfway to 1); below `visual_doubt_floor` = clearly another page. Overlays never match on the picture (a dropdown changes few pixels). [`control/src/map/visual.ts`]

## Reason

The text embeds the record's title and content, so one task page per task ("Tasks › Detail (2…5)"); the layout of the page does not change with the data.
