---
id: AF5
title: "The agent's outbox survives an unreadable state file and a full disk"
status: active
superseded_by:
area: m1-hardening-agent-frames-and-the-data-dir
---

## Decision

**The agent's outbox survives an unreadable state file and a full disk.** Builds on W8. The log is the source of truth and `state.json` a cache of it:

- An unreadable `state.json` is moved to `state.json.corrupt-<ms>` with a warning and rebuilt from the log; control's welcome acks or renumbers the rest (W9).
- The state file and the compacted log are written to a temp file, fsynced, then renamed (the directory is fsynced too).
- A state save or compaction that fails is logged, not thrown: the old log still holds every frame.
- The outbox keeps a 256 KiB `reserve` file. On a full disk (`ENOSPC`, `EDQUOT`) a `job.status` frame gives the reserve back and is written; any other frame fails with `agent disk full: <PATH> (<CODE>)`, so the job ends `failed` with that reason. The reserve is put back after the next compaction that has room.

[`agent/src/transport/outbox.ts`, `agent/src/util/durable-file.ts`]

## Reason

A `state.json` torn by a crash or a power cut made the agent crash-loop at start while its unsent frames sat on disk. On a full disk the job's last status could not be written either, so control later failed the job as lost, with the wrong reason.
