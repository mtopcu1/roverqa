---
id: UI3
title: "A 401 from any request brings back the login form; a failed start says so"
status: active
superseded_by:
area: dashboard-m1-hardening
---

## Decision

**A 401 from any request brings back the login form; a failed start says so.** The QueryClient's query and mutation caches re-ask `getMe` on any 401 (and never retry a 401), so AuthGate shows the login as soon as control confirms the session ended. A first `getMe` that fails for another reason shows "Cannot reach control." with the reason and **Retry** instead of rendering the app. [`dashboard/src/data/query-client.ts createQueryClient`, `pages/AuthGate.tsx Unreachable`]

## Reason

An expired session left every page showing "Couldn't load … not signed in" with no way to sign in except a reload, and a failed start rendered the app with nothing in it.
