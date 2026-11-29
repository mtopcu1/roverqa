---
id: SC6
title: "Screenshot layout signatures are computed on worker threads"
status: active
superseded_by:
area: control-scale-m1-hardening
---

## Decision

**Screenshot layout signatures are computed on worker threads** (1 to 2, by CPU count), memoised by image hash. Ingest and rebuild compute them before the synchronous matching step; if a worker cannot start, control logs a warning and computes them inline. [`control/src/map/visual-pool.ts`]

## Reason

Decoding a full-HD PNG takes about 100 ms. On the main thread, a burst of observations stalled every agent socket and HTTP request for over a second. The first decode after start waits for the worker to load (under a second).
