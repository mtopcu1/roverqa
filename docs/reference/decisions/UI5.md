---
id: UI5
title: "A form starts from the entity it edits and forgets it for another one"
status: active
superseded_by:
area: dashboard-m1-hardening
---

## Decision

**A form starts from the entity it edits and forgets it for another one.** Components that copy server data into local state are keyed by the entity id (`<TargetStep key>`, `<ScreenPanel key>`), and the wizard's Target step waits for the project before it renders its form. Each settings form has its own mutation. [`dashboard/src/pages/Setup.tsx`, `pages/MapPage.tsx`, `pages/settings/Limits.tsx`]

## Reason

The Target step could save its placeholders over a real project on a cold cache, a half-made split could carry another screen's observations, and a failed Timeouts save showed its error under Caps too.
