---
id: AS5
title: "One detector decides a vision outage, and it sees the browser's calls too"
status: active
superseded_by:
area: m1-hardening-agent-stops
---

## Decision

**One detector decides a vision outage, and it sees the browser's calls too.** Builds on AS3. The job counts every vision call in one place: Rover's own calls and the browser's deep-locate calls. A refused connection or a timeout counts like an error answer, and only a vision answer resets the count. The tool-error check that matched on the error text is gone. [`agent/src/vision/outage.ts`, `agent/src/mcp/tool-failures.ts`, `agent/src/job.ts`]

## Reason

Two detectors, added in parallel, counted differently. The one that read error texts missed refused connections and timeouts, and any tool that worked without vision reset it. Deep-locate calls weren't counted at all.
