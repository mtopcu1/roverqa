---
id: AF1
title: "A durable agent frame that keeps failing is parked"
status: active
superseded_by:
area: m1-hardening-agent-frames-and-the-data-dir
---

## Decision

**A durable agent frame that keeps failing is parked** (amends C9). Each failure of one (agent, seq) is counted in `dead_frames`. After 5 failures, at least 60 s after the first, control parks the frame. It acks the frame, so the frames behind it arrive, logs an error, and fails the frame's job with "frame `<type>` rejected: `<error>`" (the agent is told to stop it). Fewer failures still close with 4006, so the agent resends. A frame that then works loses its row. [`control/src/ws/hub.ts` `park`, `runs.ts` `failJob`]

## Reason

One frame that always threw (an embedder outage, a handler bug) made the agent reconnect and resend it about once a second, forever, and every frame behind it (findings too) never arrived. The 60 s floor waits out short outages.
