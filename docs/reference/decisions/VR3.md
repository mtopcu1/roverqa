---
id: VR3
title: "A failed auto-filing is a note on the finding, and a temporary failure is retried"
status: active
superseded_by:
area: m1-hardening-verification-recovery
---

## Decision

**A failed auto-filing is a note on the finding, and a temporary failure is retried.** GitHub 5xx or 429, a 403 rate limit or no network: "issue filing failed (attempt N of 5): …; the sweep retries it in M min", retried by the sweep after 10 min, then 20, 40, 80. After the 5th attempt, or for a lasting failure (token, access, no repo: "…; fix it, then use Create GitHub issue"), the finding stays `confirmed` for **Create GitHub issue**. [`control/src/findings/flow.ts autoFileAttempt`, `retryAutoFiling`]

## Reason

A failure was only a log line: the finding sat `confirmed` with no sign that filing had been tried, and a short GitHub outage meant no issue at all.
