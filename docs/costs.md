---
reviewed: 2026-11-30
---

# Costs

What a Rover run costs, per agent-hour, for each vision option. For anyone deciding between self-hosted and hosted vision, or sizing a fleet.

Deeper: [reference/settings.md](reference/settings.md#run-metrics) (run metrics fields) and [reference/vision.md](reference/vision.md#measured) (vision latency).

> [!NOTE]
> Measured on the bundled sample app (TaskBoard), two agents, November 2026. Prices are OpenRouter list prices at that time: check the model page for today's prices.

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

**Discovery** (agents exploring), per agent-hour:

| Vision setup | Steps | Vision calls | Vision tokens | Vision cost |
|---|---|---|---|---|
| OpenRouter, `qwen/qwen3-vl-8b-instruct` ($0.25 / $0.75 per million input / output tokens) | 216 | 408 | 4.6 M in, 0.1 M out | **$1.23** |
| OpenRouter, `qwen/qwen3-vl-235b-a22b-instruct` ($0.21 / $1.90) | same | same | same (estimate) | **about $1.20** (estimate from the same token volume) |
| Self-hosted vLLM, Qwen3-VL-8B-Instruct-FP8 | not measured with this version | | | $0 (hardware only) |

**Verification** (replaying a finding on a fresh app), per agent-hour: 95 steps, 157 vision calls, 1.5 M input and 42 k output tokens. With the 235B: **about $0.40**.

**Brain (Claude):** about 80 brain turns per agent-hour while exploring, about 13 while verifying. Rover records the API list-price equivalent (about $2.90 per exploring agent-hour). On a Claude subscription nothing is billed per call: it uses your 5-hour and 7-day usage windows. The share of the 7-day window per agent-hour is not measured yet: watch **Usage** in the dashboard.

> [!TIP]
> Use the 235B for hosted vision. It costs about the same as the 8B and found 20 of 20 click targets in our test (the 8B: 16 of 20). It also has more providers on OpenRouter, so fewer rate limits.

## Check your own numbers

```bash
curl -s "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>/run-metrics" -H "authorization: Bearer <API_TOKEN>" | jq '.items[] | {run_id, steps_per_hour, vision_calls, brain, vision}'
```
- `<CONTROL_URL>`, `<API_TOKEN>`, `<PROJECT_ID>`: see [Get an API token](settings.md#get-an-api-token).

You should see each recent run's steps per hour, vision calls and token counts. In the dashboard, **Runs → Run metrics** shows steps per hour and vision calls per run; **Usage → Usage per run** charts the tokens. Under **Usage → Rover's share**, **Health checks** counts the vision health check's paid probes in the range, over all projects: one chat and one locate call per endpoint. They run at most once an hour, and not at all while jobs use the endpoint ([details](vision-model-setup.md#check-it-works)).

## Keep costs down

| Lever | Effect |
|---|---|
| Usage caps per run and per day | Hard stop at a number of agent-hours, Claude 7-day points (%) or vision calls ([settings.md](settings.md#set-usage-caps)) |
| Self-hosted vision | No per-call cost; vLLM serves several agents at once |
| Fewer agents, longer runs | The map is shared: later runs explore less known ground |
