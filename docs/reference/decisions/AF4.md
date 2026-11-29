---
id: AF4
title: "One shutdown path"
status: active
superseded_by:
area: m1-hardening-agent-frames-and-the-data-dir
---

## Decision

**One shutdown path.** `Control` owns every timer: `start()` begins the periodic tasks, the findings sweep and the health checks; `stop()` ends them and the agent and host sockets; `close()` calls `stop()`, then closes the workers, the database and the data-dir lock. The server's `close()` stops, drains HTTP, then calls `Control.close()`. [`control/src/context.ts`, `control/src/server.ts`]

## Reason

Two `close()` methods each released part of it: the server's never freed the data-dir lock or the findings sweep, so control could not start again in the same process.
