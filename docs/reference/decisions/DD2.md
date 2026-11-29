---
id: DD2
title: "The dashboard ships no dead code"
status: active
superseded_by:
area: dashboard-data-layer-m1-hardening
---

## Decision

**The dashboard ships no dead code.** A test fails when an exported value is reached only by tests, when an export is used by no other file, or when a CSS class is used by no component (classes built from a template are listed). The old map layout and repro lane builders were removed; their tests moved to the ones the Map uses. [`dashboard/test/dead-code.test.ts`]

## Reason

Tests kept unused code alive, so readers couldn't tell which lane builder was real, and it had different rules from the shipped one.
