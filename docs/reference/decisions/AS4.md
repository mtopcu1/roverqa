---
id: AS4
title: "A repro ended by the stop grace sends nothing more, and its agent waits for it"
status: active
superseded_by:
area: m1-hardening-agent-stops
---

## Decision

**A repro ended by the stop grace sends nothing more, and its agent waits for it.** Builds on AS1. Each job resolves `secret:` refs from its own values, not from a store shared by all jobs. Once the agent has sent `failed` for a hung repro, whatever that repro still sends is dropped and logged. The agent takes no new job, and reports `stopping`, until the hung call returns. If it hasn't returned after 2 minutes, the agent exits, so the host or Docker Compose starts a clean one. A repro that stops in time no longer gets a second, `failed` status after the grace. [`agent/src/job.ts`, `agent/src/host/link.ts fencedLink`, `agent/src/util/secrets.ts JobSecrets`, `agent/src/agent.ts letGoWithin`]

## Reason

The hung repro kept running after its job ended. It sent a late result and status for that job and held the browser. When it ended, it put its own secret values back for the next job on the agent, which then sent the old job's keys.
