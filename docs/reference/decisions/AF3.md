---
id: AF3
title: "One control process per data dir"
status: active
superseded_by:
area: m1-hardening-agent-frames-and-the-data-dir
---

## Decision

**One control process per data dir.** At start, control takes an exclusive SQLite lock on `<data_dir>/control.lock`, before it opens the database, and holds it while it runs. A second control on the same dir exits with "data dir `<dir>` is in use by another control process". The OS drops the lock when the process ends, so a crash never blocks the next start. [`control/src/context.ts` `lockDataDir`]

## Reason

Two processes on one dir both scheduled jobs, ran the sweep and filed issues, so issues were filed twice, and each saw only its own agent sockets. A file lock (not a pid file) also holds across containers that share the volume, where both processes can be pid 1.
