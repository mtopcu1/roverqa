---
id: UI3
title: "A 401 from any request brings back the login form; a failed start says so"
status: active
superseded_by:
area: dashboard-m1-hardening
---

## Decision

**A 401 from any request brings back the login form; a failed start says so.** The QueryClient's query and mutation caches re-ask `getMe` on any 401 (and never retry a 401), so AuthGate shows the login as soon as control confirms the session ended. The login then sits over the app, which stays mounted (inert) so what the user typed survives; it says the session ended, and, when a mutation got the 401, that the last change was not saved. A first `getMe` that fails for another reason shows the reason and **Retry** instead of rendering the app: "Cannot reach control." when no answer came, "Control answered with an error." with the request's ref otherwise. Every page calls control through the app's API client (`useQ`, `useM`), Settings › GitHub included, so no request bypasses the rule; in fixture mode the fixture API answers the GitHub routes too, and `?gh=app|pat|none` picks the connection state. [`dashboard/src/data/query-client.ts createQueryClient`, `pages/AuthGate.tsx Unreachable`, `data/fixture-github.ts fixtureGitHub`]

## Reason

An expired session left every page showing "Couldn't load … not signed in" with no way to sign in except a reload, and a failed start rendered the app with nothing in it. Settings › GitHub had its own fetch client: a 401 there showed "not signed in" and never brought the login back. Replacing the app with the login form dropped every unsaved draft without a word, and a 500 on the first request read as "Cannot reach control." while control was up.
