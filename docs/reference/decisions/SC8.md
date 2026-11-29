---
id: SC8
title: "*(Superseded by SC9 for how a requeue is counted.)* **A host offline for 3 minutes loses its running jobs to the queue.** Counted from its last frame, and at the earliest from control's start, so hosts get 3 minutes to reconnect after a control restart"
status: active
superseded_by:
area: control-scale-m1-hardening
---

## Decision

*(Superseded by SC9 for how a requeue is counted.)* **A host offline for 3 minutes loses its running jobs to the queue.** Counted from its last frame, and at the earliest from control's start, so hosts get 3 minutes to reconnect after a control restart. Its slots are freed and its agents' tokens revoked; each job is requeued as a rejection by its agent, so the rejection limit bounds the retries. An agent that is still connected (only its supervisor is gone) keeps its job. [`control/src/hosts/hosts.ts requeueLost`, `HOST_LOST_MS`]

## Reason

A crashed host's jobs were held for 10 minutes and then failed: their work was lost, and the run waited with nothing running.
