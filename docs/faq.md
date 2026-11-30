---
reviewed: 2026-11-30
---

# FAQ

Short answers to what people ask before and after their first run. For anyone evaluating Rover or about to point it at their own app.

Deeper: [reference/architecture.md](reference/architecture.md) and the [glossary](reference/glossary.md).

## What is Rover?

A fleet of AI testers that explore a GUI app like people do: they look at the screen, click and type, and report what looks broken. Confirmed bugs become GitHub issues with screenshots and replay steps. See the [README](../README.md) and [reference/architecture.md](reference/architecture.md).

## What Rover is not

| Rover is not | What that means |
|---|---|
| A regression test suite | It doesn't run fixed scripts or assert expected results. Keep your tests; Rover finds what nobody wrote a test for. |
| A DOM or API tester | It sees only screenshots, through a vision model. No selectors, no console, no network probes. |
| A fixer | It reports: it files issues and commits evidence files to a branch of its own. It doesn't edit your app's source code. |
| A load or security tester | A handful of agents click at human speed. |
| For macOS or mobile apps (yet) | M1 is web apps in a browser. Linux desktop and Windows hosts are planned ([agent-hosts.md](agent-hosts.md#other-ways-to-run-agents)). |

## Can I use my Claude subscription?

Rover's brain is the official Claude Code CLI (`claude`), run with a token **you** create with `claude setup-token` and store in **Settings → Secrets** ([settings.md](settings.md#steps)).

Rover QA does not include or distribute the Claude CLI. You add it to your agent image yourself ([Add the Claude CLI to the agent image](quickstart.md#add-the-claude-cli-to-the-agent-image)) and use it under Anthropic's own terms, with your own account.

> [!IMPORTANT]
> You are responsible for using your Claude account within [Anthropic's terms](https://www.anthropic.com/legal/consumer-terms) and usage policies. Rover doesn't share, pool or resell access: each install uses its owner's own token. Rover does not decide whether automated use fits your plan: check Anthropic's terms for the plan you use.

Rover watches the account's usage windows and pauses before they run out ([usage caps](settings.md#set-usage-caps)). Your other Claude use counts against the same windows.

## Which credentials can I give Rover?

**Test accounts only.** Agents type the credentials into your app, the vision model sees the screen, and evidence goes into GitHub issues, which may be public.

> [!WARNING]
> Never use real user accounts, real customer data or production systems. Rover blurs `{{cred:…}}` fields in stored screenshots, but the vision model still sees what is typed ([reference/settings.md](reference/settings.md#credential-masking-in-screenshots)).

## Do I need a GPU?

No. A hosted OpenAI-compatible endpoint such as OpenRouter works ([vision-model-setup.md](vision-model-setup.md#b-openrouter)). A local GPU (16 GB VRAM is enough for Qwen3-VL-8B in FP8) has no per-call cost ([costs.md](costs.md)).

## Does Rover send my app's screenshots anywhere?

Screenshots go to your vision endpoint (self-hosted or the provider you chose) and, as evidence, to your GitHub repo when Rover files an issue. Claude, the brain, gets text only: screen descriptions and step results, never images. Control runs on your machine.

## Does my app have to run in Docker?

No. Rover itself (control and the agents) runs in Docker today. Your app has three [app modes](app-modes.md). It runs anywhere the agents reach (**App at a URL**), in Rover's compose stack (**App next to Rover**), or in each agent container (**App inside the agent**). A native Windows agent for desktop apps is planned.

## Why did Rover miss a bug I can see?

It explores where the map is thin and what its personas would try. A short run covers a few screens. Point it with a mission goal or a persona ([personas.md](personas.md)), or run longer.

## Why is a finding "flaky" or "not reproduced"?

Rover replays the steps 3 times and resets the app before each attempt. If the app doesn't start from the same state each time, the replay diverges. Set a reset URL and pin the clock and data seed ([add-your-app.md](add-your-app.md#set-up-the-project)). Each job gets an app instance of its own. With only one app URL, jobs take turns on the same app. Instances that share a database or backend still see each other's data. Give each instance its own data, or use **App inside the agent**, which gives each job its own copy ([app modes](app-modes.md)).

## It reported something that is by design

Label the issue `rover:intended`. Rover stores it as a known limit and stops reporting it ([findings.md](findings.md#not-a-bug-mark-it-intended)).

## Can I use the dashboard with only a keyboard?

Yes, at any window width or zoom level. Dialogs, side sheets and the image viewer (Launch, Edit persona, Add host, the issue result, screenshots) work like this:

| Key | What happens |
|---|---|
| Opening | Focus moves into the dialog |
| Tab, Shift+Tab | Stay inside the dialog until it closes |
| Esc | Closes it; focus goes back to the button that opened it |

Outside a text field, **L** opens Launch. Speech input or a stray key can trigger it: turn it off in **Settings › Appearance** (**Keyboard shortcut L opens Launch**), per browser.

## How fresh is the dashboard during a run?

Views refresh at most about once a second while a run streams events; the usage summary refreshes every 30 seconds. A browser tab in the background sends no requests and catches up when you switch back to it. Several open tabs therefore cost control little.

## Where do I start?

[Quickstart](quickstart.md), then [Add your own app](add-your-app.md). All docs: [index.md](index.md).
