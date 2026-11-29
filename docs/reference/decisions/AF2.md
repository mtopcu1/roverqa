---
id: AF2
title: "Control deletes an outbox frame once the agent acks it"
status: active
superseded_by:
area: m1-hardening-agent-frames-and-the-data-dir
---

## Decision

**Control deletes an outbox frame once the agent acks it** (migration 0021 drops the acked frames kept so far). `agents.acked_control_seq` still records the highest ack; nothing reads it yet. [`control/src/ws/hub.ts` `markAcked`]

## Reason

Acked frames are never resent, and the table grew by every `job.assign` and `job.stop` ever sent, one agent row per host-started job.
