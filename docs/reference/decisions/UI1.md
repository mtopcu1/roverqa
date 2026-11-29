---
id: UI1
title: "A failed request never renders as an empty state"
status: active
superseded_by:
area: dashboard-m1-hardening
---

## Decision

**A failed request never renders as an empty state.** Pages wrap their data in `QueryState`: loading, then "Couldn't load `<what>`: `<message>`" with **Retry** (in place of the content when there is no data, above it when only a refresh failed), then the content. A failed project list shows above every page, and "No project yet" only appears once the list loaded empty. [`dashboard/src/components/ui.tsx QueryState`, `components/Layout.tsx ProjectsError`]

## Reason

"No agents connected" or "No run yet" during a control outage sent users to fix things that were fine.
