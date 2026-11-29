---
id: DL1
title: "Every modal dialog and sheet uses `useModal`"
status: active
superseded_by:
area: dashboard-dialogs-m1-hardening
---

## Decision

**Every modal dialog and sheet uses `useModal`**: it moves focus in on open, keeps Tab and Shift+Tab inside, closes on Escape and returns focus to the opener, or to the control that replaced it (`returnFocus`). Only the topmost modal reacts to keys. Sheets are `<div role="dialog">`, not `<aside>`. `e2e/dialogs.spec.ts` checks each dialog. [`dashboard/src/components/useModal.ts`]

## Reason

Four of the dialogs declared `aria-modal` but let Tab reach the page behind, and focus landed on the page body or an unrelated link after closing.
