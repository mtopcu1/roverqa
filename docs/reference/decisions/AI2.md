---
id: AI2
title: "Repro jobs and repro analysis jobs check for the Claude CLI too, and every `claude -p` call goes through one adapter"
status: active
superseded_by:
area: agent-image
---

## Decision

**Repro jobs and repro analysis jobs check for the Claude CLI too, and every `claude -p` call goes through one adapter.** Builds on AI1. The check runs before any kind of job starts, so a repro or analysis job on an agent without the CLI fails at once with the same `Claude CLI not found on this agent …`. The brain runner and the analysis question share one module that finds the CLI, starts `claude -p`, stops a silent part after 10 minutes and stops a part with SIGTERM, then SIGKILL. [`agent/src/brain/claude.ts`, `agent/src/job.ts`]

## Reason

Repro jobs skipped the check, so an analysis ended with `spawn claude ENOENT`. The analysis had its own copy of the spawn code, which had drifted from the brain runner's (no silence watchdog).
