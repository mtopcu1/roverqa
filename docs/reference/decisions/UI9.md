---
id: UI9
title: "A link to a missing finding or run says so"
status: active
superseded_by:
area: dashboard-m1-hardening
---

## Decision

**A link to a missing finding or run says so.** When `getFinding` or `getRun` answers 404, the page shows **Finding not found** / **Run not found** with a link back to the list. [`dashboard/src/components/ui.tsx NotFound`]

## Reason

The Findings page opened the first finding instead, and Runs showed an empty "Session replay", so a wrong link looked like a different finding or a run with no steps.
