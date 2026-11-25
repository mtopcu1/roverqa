---
reviewed: 2026-11-25
---

# Personas

A persona is who the agent pretends to be: a short prompt, plus behaviour hints the brain gets as "Your habits". New projects start with five defaults. You can edit or delete them under **Personas** in the dashboard, or with the API below. For anyone tuning what agents try.

Deeper: [reference/exploration.md](reference/exploration.md) (how the brain uses the persona while it explores).

## Defaults

| Persona | Id | Acts | Habits (short) |
|---|---|---|---|
| Curious first-time user | `per_curious0001` | coarse | Follows labels, opens every menu and dialog, fills forms with realistic values |
| Impatient power user | `per_impatient01` | fine | Double-clicks, cancels halfway, keyboard shortcuts, starts a second action early |
| Keyboard-only user | `per_keyboard001` | fine | Tab / Shift+Tab / Enter / Space / Escape only, reports focus traps |
| Chaos monkey | `per_chaosmonkey` | fine | Very long text, emoji, markup, odd numbers and dates, empty required fields |
| Careful admin | `per_carefuladmn` | coarse | Settings, roles and permissions; reloads to check changes were saved |

> [!NOTE]
> Defaults are seeded only when a new project is created **without** personas. Existing projects are never changed. The full text is in `packages/control/src/projects/default-personas.ts`.

## Steps

1. Create a project without `personas` to get the five defaults.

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

2. Change a persona's prompt or habits. You can also do this in the dashboard under **Personas**.

   ```bash
   curl -s -X PUT "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>/personas/per_chaosmonkey" \
     -H "authorization: Bearer <API_TOKEN>" -H 'content-type: application/json' \
     -d '{"id": "per_chaosmonkey", "name": "Chaos monkey", "system_prompt": "<PROMPT>", "hints": ["<HINT>"], "act_granularity": "fine"}'
   ```
   - `<PROJECT_ID>`: the project id (`prj_…`).
   - `<PROMPT>`: who this user is, in two or three sentences.
   - `<HINT>`: one habit per entry, e.g. "pastes 10 000 characters into search".

## Check it works

```bash
curl -s "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>" -H "authorization: Bearer <API_TOKEN>" | jq '.personas[] | {name, hints}'
```
You should see each persona with its hints.

## Troubleshooting

| Problem | Fix |
|---|---|
| A new project has only one persona | The request sent `personas`; defaults are seeded only when none are given. Add them with `PUT …/personas/<ID>`. |
| An existing project has no defaults | Expected: existing projects are not changed. Add them with `PUT …/personas/<ID>`. |
| The agent ignores the habits | Habits are hints, not rules. Put must-do behaviour in the prompt itself. |
