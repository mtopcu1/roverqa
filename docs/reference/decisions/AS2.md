---
id: AS2
title: "The reconnect backoff resets only on progress"
status: active
superseded_by:
area: m1-hardening-agent-stops
---

## Decision

**The reconnect backoff resets only on progress:** when control acks a seq it hadn't acked before, or when the agent has nothing to resend. A welcome alone doesn't reset it. [`agent/src/transport/client.ts`]

## Reason

Control closing on the same frame each time (4006) made the agent reconnect about once a second, for ever, without a heartbeat.
