---
id: PS2
title: "A project's config JSON is read in one place, through the `ProjectConfig` schema"
status: active
superseded_by:
area: control-persistence-m1-hardening
---

## Decision

**A project's config JSON is read in one place, through the `ProjectConfig` schema.** Only `store/projects.ts` touches `projects.config_json`; steering, usage and health ask it or `RawStore`. A finding's history, confirm attempts and dedupe vector are loaded for a whole page at once (`store/findings.ts findingsFromRows`). [`control/src/store/projects.ts`, `control/src/store/findings.ts`]

## Reason

Three modules parsed the config without its defaults, and the findings list ran three queries per finding.
