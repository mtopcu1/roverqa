---
id: SC4
title: "A live-events client that falls 1,000 events or 4 MiB behind is disconnected"
status: active
superseded_by:
area: control-scale-m1-hardening
---

## Decision

**A live-events client that falls 1,000 events or 4 MiB behind is disconnected.** Each client's queue serializes events once and reads them by index. [`control/src/events.ts LiveQueue`]

## Reason

A client that stopped reading grew an unbounded queue in control's memory; EventSource reconnects on its own and the dashboard refetches on reconnect.
