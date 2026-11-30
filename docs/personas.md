---
reviewed: 2026-11-30
---

# Personas

A persona is someone the agent pretends to be: a short prompt, plus habits the brain gets as "Your habits". New projects start with a preset cast of ten. You can edit, delete or add them under **Personas** in the dashboard, or with the API below. For anyone tuning what agents try.

Deeper: [reference/exploration.md](reference/exploration.md) (how the brain uses the persona while it explores).

Open a persona, read its habits, edit it:

<a href="images/demo-personas.mp4"><img src="images/demo-personas.gif" width="800" alt="Clip: the persona cards, a habit chip, then one persona's edit sheet, closed without saving"></a>

## The preset cast

| Persona | Id | Style | Screen | Habits |
|---|---|---|---|---|
| Walter, 78 · Tech novice | `per_grandpa` | Explorer | 1366×768 | Double-clicks links, ignores icon-only buttons, zooms to 150 %, gets lost after pop-ups |
| Mia, 3 · Chaos | `per_toddler` | Adversarial | 820×1180 | Random taps, mashes one button repeatedly, drags things around, goes back and forth |
| Jayden, 16 · Impatient | `per_teen` | Explorer | 390×844 | Skips onboarding, clicks while loading, spams the back button, never reads error messages |
| Aisha, 38 · Busy parent | `per_parent` | Explorer | 390×844 | Leaves forms half-filled, switches tabs mid-task, returns after a break, uses one hand |
| Kenji, 31 · Power user | `per_power` | Explorer | 1440×900 | Keyboard shortcuts, bulk edits, many tabs, combines filters and sorting |
| Sofia, 45 · Admin | `per_admin` | Explorer | 1280×720 | Invites people, changes roles, edits settings |
| Daniel, 29 · Keyboard only | `per_keyboard` | Explorer | 1280×720 | Tabs through everything, only Enter and Space, checks the focus outline, reads labels, not colours |
| Priya, 24 · International | `per_intl` | Explorer | 1280×720 | Unicode names, DD/MM dates, very long words, right-to-left text |
| Max, 27 · Saboteur | `per_saboteur` | Adversarial | 1280×720 | Pastes 10,000 characters, special characters, double submits, empty forms |
| Tom, 52 · Small business | `per_owner` | Explorer | 1366×768 | Slow network, small screen, exports and prints, keeps many windows open |

- **Style** is `act_granularity`: Explorer = `coarse` (short goals per step), Adversarial = `fine` (one action per step).
- The full prompts are in `packages/shared/src/persona-presets.ts`.
- A persona card shows the picture, name, style, tagline, whether it runs now, and up to 4 habits as chips.

> [!NOTE]
> The cast is seeded only when a new project is created **without** personas (or with an empty list). Existing projects keep theirs. To add a preset back, press **New persona** (the card reads "Pick from the preset cast of 10 or start blank") and pick it under **Preset cast of 10**. A project with no personas shows **Choose from the preset cast**.

## What a persona has

| Field | Default | What it does |
|---|---|---|
| `name`, `system_prompt` | required | Who this is, in 2–3 sentences. The brain reads the prompt |
| `hints` | `[]` | Habits, one per entry. Passed to the brain unchanged |
| `act_granularity` | `coarse` | `coarse` = Explorer, `fine` = Adversarial |
| `viewport` | 1280×720 | The browser window size (below) |
| `locale`, `timezone` | `en-US`, `UTC` | The browser's language and time zone |
| `brain_model` | the global brain model (**Settings → Brain (Claude)**) | Another brain model for this persona |
| `avatar` | `null` | A preset picture: `grandpa`, `toddler`, `teen`, `parent`, `power`, `admin`, `screenreader`, `student`, `saboteur`, `owner`. `null` shows initials |
| `tagline` | `""` | The line under the name, e.g. `78 · Tech novice`. Display only: the brain never sees it |

> [!WARNING]
> **Screen sizes are window sizes only.** The editor offers **Desktop** (1280×720), **Laptop** (1440×900), **Tablet** (820×1180), **Phone** (390×844) and **Custom**. Tablet and Phone make the browser window that size, so the app shows its narrow layout. The browser is still a desktop browser: mouse clicks, no touch events, a desktop user agent. Apps that check the user agent or need touch won't show their mobile behaviour.

> [!NOTE]
> **Screenshots have a size limit.** Control stores and reads screenshots up to 8192 px a side and 40 megapixels, and refuses bigger ones. The limit applies to the screenshot's pixels: the viewport times `device_scale_factor` on each side. Every preset (scale 1) is far below it. 3840×2160 works up to scale 2; at scale 3 its screenshots are refused and the agent logs `control refused blob`.

## Steps

1. Create a project without `personas` to get the preset cast.

   ```bash
   curl -s -X POST "<CONTROL_URL>/api/v1/projects" \
     -H "authorization: Bearer <API_TOKEN>" -H 'content-type: application/json' \
     -d '{"name": "Sample app", "target": {"platform": "web", "ready": {"kind": "url", "url": "<APP_URL>"}}, "vision_roles": {"insight_endpoint_id": "<ENDPOINT_ID>"}}' \
     | jq '.personas[].name'
   ```
   - `<CONTROL_URL>`: where control runs, e.g. `http://localhost:8640`.
   - `<API_TOKEN>`: see [Get an API token](settings.md#get-an-api-token).
   - `<APP_URL>`: the app under test, as the agents reach it. It depends on the [app mode](app-modes.md): **App at a URL**, **App next to Rover** or **App inside the agent**.
   - `<ENDPOINT_ID>`: a vision endpoint id (`vep_…`) from **Settings → Vision models**.

2. Change a persona's prompt or habits. In the dashboard: **Personas** → **Edit** on its card.

   ```bash
   curl -s -X PUT "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>/personas/per_saboteur" \
     -H "authorization: Bearer <API_TOKEN>" -H 'content-type: application/json' \
     -d '{"id": "per_saboteur", "name": "Max", "tagline": "27 · Saboteur", "avatar": "saboteur", "system_prompt": "<PROMPT>", "hints": ["<HINT>"], "act_granularity": "fine"}'
   ```
   - `<PROJECT_ID>`: the project id (`prj_…`).
   - `<PROMPT>`: who this user is, in two or three sentences.
   - `<HINT>`: one habit per entry, e.g. "pastes 10,000 characters into search".

3. Run agents as one persona: **▶ Launch** on its card opens the Launch sheet with only that persona, at 1 agent.

## Check it works

```bash
curl -s "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>/persona-stats" -H "authorization: Bearer <API_TOKEN>" | jq '.[] | {persona_id, runs, bugs_found, running}'
```

You should see one entry per persona: its runs, confirmed bugs and whether it runs now. These are the numbers on the cards. A bug counts for the persona whose agent reported it; verification jobs don't count.

## Troubleshooting

| Problem | Fix |
|---|---|
| A new project has only one persona | The request sent `personas`; the cast is seeded only when none are given. Add presets with **New persona → Preset cast of 10**. |
| An existing project still has the old personas | Expected: existing projects are not changed. Add presets with **New persona → Preset cast of 10**. |
| The agent ignores the habits | Habits are hints, not rules. Put must-do behaviour in the prompt itself. |
| The phone persona doesn't get the mobile site | The app picks it by user agent or touch support, which the agent doesn't fake. See the warning above. |
| `400` with `avatar` in the message | Use one of the ten keys in the table above, or `null`. |
| `400`: `must not be blank` or `must be an IANA time zone, e.g. Europe/Berlin` | Give the persona a name, and a time zone such as `Europe/Berlin` or `UTC`. |
