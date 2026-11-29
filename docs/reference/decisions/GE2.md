---
id: GE2
title: "One way to call GitHub for a project"
status: active
superseded_by:
area: m1-hardening-github-errors
---

## Decision

**One way to call GitHub for a project.** `GitHubTokenProvider.client(target)` and `.request(target, …)` resolve the token per request (app installation token, else the PAT) and, when GitHub rejects an installation token (401), mint a new one and send once more. The issue filer, the test issue, the status route and the Health check all use them, over one transport (`githubFetch` and `githubApiBase`; the Health-only `githubApi` is gone). [`control/src/github/token.ts`]

## Reason

Each path reached GitHub its own way: after a token was revoked, only filing recovered; the test issue and the status said to reconnect, and Health used another transport and could blame the network.
