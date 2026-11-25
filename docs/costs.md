---
reviewed: 2026-11-25
---

# Costs

What a Rover run costs, per agent-hour, for each vision option. For anyone deciding between self-hosted and hosted vision, or sizing a fleet.

Deeper: [reference/settings.md](reference/settings.md#run-metrics) (run metrics fields) and [reference/vision.md](reference/vision.md#measured) (vision latency).

> [!NOTE]
> The numbers below are **placeholders** until the maintainers fill in measured values. Rows marked `TBD` are not measured yet.

## Where the cost comes from

```mermaid
flowchart LR
  Step["One agent step"] --> Brain["Brain: Claude<br/>(your subscription)"]
  Step --> Vision["Vision: 1+ calls,<br/>one screenshot each"]
  Step --> Control["Control: CPU, disk<br/>(your machine)"]
```

| Part | Billed how | Notes |
|---|---|---|
| Brain (Claude Code) | Your Claude subscription's usage windows (5-hour and 7-day) | Rover pauses the fleet at 60 % of the 7-day window by default ([usage caps](settings.md#set-usage-caps)) |
| Vision, self-hosted | Electricity and the GPU you already have | No per-call cost |
| Vision, hosted (OpenRouter) | Per token, per call | Each step sends at least one screenshot (~900 image tokens at 1280×720) |
| Control, agents | Your machines | One agent container needs about 1 GB `/dev/shm` plus Chromium |
| Your app | Your machines | Depends on the [app mode](app-modes.md). **App at a URL** and **App next to Rover**: one shared copy. **App inside the agent**: one copy per agent container, so add its CPU and memory to each agent |

## Measured

| Setup | Steps per agent-hour | Vision calls per agent-hour | Vision cost per agent-hour | Claude 7-day window per agent-hour |
|---|---|---|---|---|
| Self-hosted vLLM, Qwen3-VL-8B-Instruct-FP8 | TBD | TBD | $0 (hardware only) | TBD |
| OpenRouter, `qwen/qwen3-vl-8b-instruct` | TBD | TBD | TBD | TBD |
| Other hosted endpoint | TBD | TBD | TBD | TBD |

## Check your own numbers

```bash
curl -s "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>/run-metrics" -H "authorization: Bearer <API_TOKEN>" | jq '.items[] | {run_id, steps_per_hour, vision_calls, brain, vision}'
```
- `<CONTROL_URL>`, `<API_TOKEN>`, `<PROJECT_ID>`: see [Get an API token](settings.md#get-an-api-token).

You should see each recent run's steps per hour, vision calls and token counts. The dashboard shows the same under **Usage → Usage per run**.

## Keep costs down

| Lever | Effect |
|---|---|
| Usage caps per run and per day | Hard stop at a number of agent-hours or vision calls ([settings.md](settings.md#set-usage-caps)) |
| Self-hosted vision | No per-call cost; vLLM serves several agents at once |
| Fewer agents, longer runs | The map is shared: later runs explore less known ground |
