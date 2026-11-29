---
id: UI2
title: "Nothing renders blank while waiting"
status: active
superseded_by:
area: dashboard-m1-hardening
---

## Decision

**Nothing renders blank while waiting.** Until control first answers, the window says "Connecting to control…" (`role="status"`), and after 10 s "Control is not answering" with **Retry** (which cancels the hung request first). Pages show "Loading …" with `aria-busy` until their first answer, and the shell waits for the project list before rendering a page. [`dashboard/src/pages/AuthGate.tsx CONNECT_TIMEOUT_MS`, `components/Layout.tsx ProjectsGate`]

## Reason

A slow or hung control looked like a broken, white page, and pages flashed "No run yet" before their data came.
