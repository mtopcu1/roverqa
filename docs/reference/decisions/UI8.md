---
id: UI8
title: "Long lists say how much is shown and load the rest on request"
status: active
superseded_by:
area: dashboard-m1-hardening
---

## Decision

**Long lists say how much is shown and load the rest on request.** Findings (500 per page) and Runs (200 per page) read `listFindings` / `listRuns` page by page with `page.next_cursor`, show **Showing N of M**, and a **Load more** button only while there is a next page. A linked finding outside the loaded pages is read with `getFinding`. [`dashboard/src/data/hooks.tsx usePagedList`, `components/ui.tsx ListMore`]

## Reason

The lists read one page and ignored `next_cursor`, so findings and runs past the first page were silently missing, and a link to one showed another finding.
