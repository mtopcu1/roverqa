# @roverqa/dashboard

The Rover QA web dashboard: overview, live feed, map, findings, runs, personas and fleet, usage, and settings (with the first-run setup wizard). Control serves the built files; for development it also runs on its own, on the synthetic sample dataset.

## How it gets its data

```mermaid
flowchart LR
  Pages[Pages] --> Hooks[React Query hooks]
  Hooks --> Api{Api}
  Api -- default --> Http[HTTP client<br/>API_ROUTES + zod] --> Control[control /api/v1]
  Api -- mode fixtures --> Fx[Fixture adapter<br/>replay clock] --> Data[shared/fixtures/taskboard]
  Control -- SSE LiveEvent --> Hooks
  Fx -- step.created replay --> Hooks
```

- Both data sources implement one `Api` interface (`src/data/api.ts`). Pages never know which one they use.
- The HTTP client builds every call from the contract's route table and validates each response with its zod schema.
- Images load by hash: `/api/v1/blobs/<sha256>` from control, or the fixture blob folder.

## Before you start

- Node 22 and pnpm (see the repo root `package.json`).
- Dependencies installed from the repo root.

```bash
pnpm install
```

## Steps

1. Run it on the sample dataset (no control needed):

   ```bash
   pnpm --filter @roverqa/dashboard dev:fixtures
   ```

   Open `http://localhost:5173`. The two running agents replay their steps live, 3× faster than recorded. Add `?speed=<SPEED>` to the URL to change that.
   - `<SPEED>`: replay speed, e.g. `1` for real time or `10` for fast.

   Actions follow control's rules: a finding action control would refuse answers `409`, and saving a project merges like control does.

2. Run it against a local control on port 8640 (the dev server proxies `/api`):

   ```bash
   pnpm --filter @roverqa/dashboard dev
   ```

3. Build the static files control serves:

   ```bash
   pnpm --filter @roverqa/dashboard build
   ```

   The output is in `packages/dashboard/dist/`.

## Check it works

Run the unit tests and the browser smoke test (builds the app on the sample dataset, opens every page in Chromium):

```bash
pnpm --filter @roverqa/dashboard test && pnpm --filter @roverqa/dashboard test:e2e
```

You should see all Vitest tests pass, then `28 passed` from Playwright in well under a minute.

> [!NOTE]
> The first Playwright run needs a browser: `pnpm --filter @roverqa/dashboard exec playwright install chromium`.

## Troubleshooting

| Error | Fix |
|---|---|
| Blank page, console says `Cannot reach control` | Control isn't running on port 8640. Start it, or use `dev:fixtures`. |
| A login form appears | Control wants the admin password set at first start. Sign in, or use `dev:fixtures`. |
| `Control's answer didn't match this dashboard version: reload the page.` (the console has `response does not match the contract`) | Control and dashboard were built from different contracts. Rebuild both from the same commit. |
| `Got a web page instead of control's answer` | Something in front of control (a proxy or a login page) answered. Open the dashboard on control's own address, or let the proxy pass `/api` through. |
| Playwright: `Executable doesn't exist` | Install the browser: `pnpm --filter @roverqa/dashboard exec playwright install chromium`. |
| Playwright: `port 4179 is already in use` | Stop the other `vite preview`, or let the test reuse it (it does outside CI). |
| Live feed stays on "No steps yet" | No agent has a running job. Start one with **Runs → Launch**. |
| The app opens the setup wizard instead of the overview | No project or no vision endpoint is configured yet. Finish the wizard; afterwards everything is under **Settings**. |
| A component colour doesn't change with the theme | It uses a raw colour. Use a `var(--…)` token from `tokens.css`; `pnpm test` lists every raw colour it finds. |
| Sidebar shows a warning under **System** | A health check failed. Open **Settings › Health**; each failing row has a copyable fix. |

## UI rules

| Rule | Example |
|---|---|
| Never render an action the user can't use now. Hide it, or show what to do instead. Don't grey it out with no reason. | **Stop run** appears only while a run is going. With no project, the sidebar shows **Create a project** instead of **Launch**. |
| A button may be disabled only while its own request runs, or while its form isn't valid yet. | **Save** while saving; **+ Add credential** until name and value are set. |
| A failed action shows control's message next to it, never an internal operation name. | `internal error (ref 01J…)` under the page head. |
| Don't dim text with `opacity`. Use a text colour token, so contrast is checked in every theme. | An offline host keeps its name in `--text-secondary`; only its slot squares fade. |

## Reference

| Script | What it does |
|---|---|
| `dev` | Dev server, data from control (`/api` proxied to `localhost:8640`) |
| `dev:fixtures` | Dev server on the sample dataset |
| `build` | Typecheck and build for control (`dist/`) |
| `build:fixtures` | Build on the sample dataset (`dist-fixtures/`) |
| `test` | Vitest: data adapters, formatters, contract checks, theme tokens (no raw colours, contrast) |
| `test:e2e` | Playwright smoke test on the `build:fixtures` output |
| `brand:png` | Re-renders the favicon, app icons and social preview PNGs from the SVGs in `public/` |

| Variable | Default | Meaning |
|---|---|---|
| `VITE_DATA` | unset | `fixtures` serves the sample dataset (same as `--mode fixtures`) |
| `VITE_CONTROL_URL` | same origin | Control's origin when the dashboard is hosted elsewhere |
| `VITE_REPLAY_SPEED` | `3` | Fixture replay speed |

| Code | Contents |
|---|---|
| `src/data/api.ts` | `Api` interface, typed HTTP client, SSE subscription |
| `src/data/fixtures.ts` | Fixture adapter: every route on the sample dataset, replay clock |
| `src/data/derive.ts`, `format.ts`, `settings-view.ts` | Pure view models and formatters (unit-tested) |
| `src/styles/tokens.css` | Design tokens as CSS variables, one `[data-theme]` block per theme (Mission is the default) |
| `src/theme/theme.ts` | Theme ids, stored choice (`localStorage`), `useTheme()`; `index.html` applies it before first paint |
| `src/pages/` | One file per page |
| `src/components/Brand.tsx` | The Rover mark and wordmark, coloured by the theme accent |
| `public/` | Favicon, app icons, `manifest.webmanifest` (PNGs made by `brand:png`) |
| `src/pages/settings/` | Settings: one file per sub-page (Health, Secrets, Vision, Brain, Agents & hosts, …) and the Add host dialog |
