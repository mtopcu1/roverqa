---
id: AI1
title: "The agent image does not include the Claude CLI; a job without it fails at once"
status: active
superseded_by:
area: agent-image
---

## Decision

**The agent image does not include the Claude CLI; a job without it fails at once.** `deploy/agent.Dockerfile` installs no `claude`: the user adds it in their own image `FROM` it ([quickstart](../../quickstart.md#add-the-claude-cli-to-the-agent-image)). A job whose agent finds no `ROVERQA_CLAUDE_BIN` (a path, or a name on `PATH`) fails before the app reset or the browser with `Claude CLI not found on this agent …`, naming the fix and that doc section; control's **Health → Agents** row fails with the same reason until an agent makes a step. On a host, doctor's `Claude CLI installed` row marks the host degraded. [`agent/src/brain/find-cli.ts`, `agent/src/job.ts`, `control/src/health/service.ts noteCliMissing`]

## Reason

Rover QA does not distribute the Claude Code CLI. Without the check, a job opened a browser, reset the app and tried `claude` three times before failing with `spawn claude ENOENT`.
