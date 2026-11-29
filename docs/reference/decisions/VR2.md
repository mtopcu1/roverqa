---
id: VR2
title: "The verification verdict is stored, and reconcile finishes half-done verifications"
status: active
superseded_by:
area: m1-hardening-verification-recovery
---

## Decision

**The verification verdict is stored, and reconcile finishes half-done verifications.** The layers write the verdict to `findings.pending_verdict_json`; the flow moves the finding and clears it in one transaction. The sweep and control's start: handle layer jobs that ended unseen, apply stored verdicts, and end a verifying finding with no repro job and no verdict `inconclusive` ("verification lost: …") after 10 minutes. The scheduler runs only after the analysis pointing at a new job is saved, and a scheduler throw there is logged. [`flow.ts` `reconcile`, `repro-layers.ts` `pendingVerdict`, `place`]

## Reason

The verdict was an in-memory handoff: a restart between the job's end and the status move left the finding verifying forever. Inconclusive keeps it retryable; it is never a wrong `not_reproduced`.
