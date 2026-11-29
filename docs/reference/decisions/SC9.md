---
id: SC9
title: "A lost agent is counted apart from a rejection"
status: active
superseded_by:
area: control-scale-m1-hardening
---

## Decision

**A lost agent is counted apart from a rejection** (supersedes SC8's "requeued as a rejection"). A host offline for 3 minutes, an agent container that did not start or never appeared, and an agent that comes back without its job send the job back to the queue as a lost agent: `job_executor_losses`, not `job_rejections`. The job fails after 3 losses ("lost its agent 3 times: …"), so retries stay bounded. A loss never uses up the rejection limit, and a job that fails on its first rejection (a repro cause analysis) is requeued. An agent that comes back idle no longer fails its job. [`control/src/runs/runs.ts onExecutorLost`, `EXECUTOR_LOSSES_TO_FAIL`]

## Reason

SC8 let infrastructure faults use up the limit meant for agents that refuse a job. Three crashed hosts failed a job and its run as "rejected by every agent", and a repro analysis failed on the first lost host, which pointed the user at the wrong cause.
