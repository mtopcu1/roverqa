---
id: LC6
title: "After a restart, agents get 10 minutes from control's start to come back"
status: active
superseded_by:
area: m1-hardening-job-lifecycle
---

## Decision

**After a restart, agents get 10 minutes from control's start to come back.** The lost-agent sweep counts an offline agent's time from its last heartbeat or from control's start, whichever is later, as the host check already does with `HOST_LOST_MS`. An agent that never reconnects is still lost 10 minutes after the restart. The agent's last heartbeat stays as it was, so "last seen" stays true. [`control/src/runs/app-instances.ts sweep`]

## Reason

The sweep counted from the heartbeat before the outage. When control was down for more than 10 minutes (an upgrade, a host reboot, a crash), its first tick, 5 seconds after the start, failed every running job as "agent lost", although the agents were healthy and reconnected seconds later.
