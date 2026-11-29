---
id: GE1
title: "\"Can't reach GitHub\" only for real network failures"
status: active
superseded_by:
area: m1-hardening-github-errors
---

## Decision

**"Can't reach GitHub" only for real network failures:** a connection, DNS, proxy or TLS error code, or a timeout. Any other error, such as a `TypeError` in control's own code, is a 500 with the error in control's log. A 2xx answer whose body isn't JSON is a `GitHubError` ("unexpected response"). [`control/src/github/errors.ts`, `control/src/github/client.ts`]

## Reason

Before, every `TypeError` read as a network problem, and a non-JSON answer failed later as a `TypeError`. The user was told to check the network for a bug or a proxy page.
