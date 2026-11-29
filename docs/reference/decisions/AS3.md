---
id: AS3
title: "A vision outage fails the job"
status: active
superseded_by:
area: m1-hardening-agent-stops
---

## Decision

**A vision outage fails the job.** After 5 vision calls in a row fail (each already retried on 429 and 5xx), the job stops and ends `failed` with `vision endpoint <NAME> failing: <error>`. A suspect whose gate check can't run is still sent, with no symptom check: control keeps it as `rejected_at_gate`, and **Retry repro** verifies it. An `unclear` gate answer is no longer told to the brain as "the screen doesn't show it". The fallback endpoint (`fallback_endpoint_id`) is still unused: it needs the endpoint in the job assignment, a contract change. [`agent/src/vision/outage.ts`, `agent/src/host/session.ts`, `agent/src/vision/client.ts`]

## Reason

During an outage the brain carried on blind, findings were lost as tool errors, and the job still ended `completed`.
