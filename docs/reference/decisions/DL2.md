---
id: DL2
title: "No dialog writes its own modal plumbing"
status: active
superseded_by:
area: dashboard-dialogs-m1-hardening
---

## Decision

**No dialog writes its own modal plumbing**: the image viewer and the pair-review summary use `useModal` too (the viewer with `lockScroll`). `test/modal-plumbing.test.ts` fails any `aria-modal` component without `useModal` or with its own Tab trap, Escape handler or focus return.

## Reason

The same code had been written six times, in two different Tab traps, and two copies had drifted (no trap, no focus return).
