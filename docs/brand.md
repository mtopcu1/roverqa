---
reviewed: 2026-11-29
---

# Brand

How Rover QA looks: the logo, colours and fonts, where each file lives and how to rebuild the PNGs. For anyone making a slide, a screenshot, a page or a change to the dashboard.

## The logo

The mark is a small rover: a rounded body, a camera eye, a short antenna and two wheels. The lockup is the mark plus the wordmark.

| File | Use it on | Preview |
|---|---|---|
| [`rover-lockup-on-dark.svg`](assets/brand/rover-lockup-on-dark.svg) | Dark backgrounds | <img src="assets/brand/rover-lockup-on-dark.svg" height="28" alt="Lockup on dark"> |
| [`rover-lockup-on-light.svg`](assets/brand/rover-lockup-on-light.svg) | Light backgrounds | <img src="assets/brand/rover-lockup-on-light.svg" height="28" alt="Lockup on light"> |
| [`rover-mark-mint-on-dark.svg`](assets/brand/rover-mark-mint-on-dark.svg) | Mark alone, dark background | <img src="assets/brand/rover-mark-mint-on-dark.svg" height="28" alt="Mint mark"> |
| [`rover-mark-dark-on-light.svg`](assets/brand/rover-mark-dark-on-light.svg) | Mark alone, light background | <img src="assets/brand/rover-mark-dark-on-light.svg" height="28" alt="Dark mark"> |
| [`rover-mark-dark-on-mint.svg`](assets/brand/rover-mark-dark-on-mint.svg) | Mark alone, mint background | <img src="assets/brand/rover-mark-dark-on-mint.svg" height="28" alt="Dark mark for mint"> |
| [`rover-app-icon.svg`](assets/brand/rover-app-icon.svg) | App icon: manifest, home screens | <img src="assets/brand/rover-app-icon.svg" height="28" alt="App icon"> |
| [`rover-favicon.svg`](assets/brand/rover-favicon.svg) | Browser tab | <img src="assets/brand/rover-favicon.svg" height="28" alt="Favicon"> |

## Logo rules

| ✅ Do | ❌ Don't |
|---|---|
| Mint `#4ADE9B` mark on dark, `#0E1014` mark on light or mint | Any other colour for the mark outside the dashboard themes |
| Fill the eye and the wheel outlines with the background colour | Recolour the eye, or give it its own colour |
| Keep clear space of one antenna height on every side | Put text or edges inside that space |
| Scale the mark to 1.25 × the text size in a lockup | Stretch, rotate, outline or add shadows |
| Use the favicon file below 32 px | Shrink the full lockup to icon size |

- **Antenna height** = from the top of the antenna ball to the top of the body: 15 of the mark's 64 units, about a quarter of its height.
- In the dashboard the mark takes the current theme's accent. The favicon and app icons always stay mint.

> [!WARNING]
> Don't redraw the mark from a screenshot. Start from the SVGs above: they are the source for every other format.

## Colours

The default palette is **Mission**. The dashboard reads these as CSS variables from `packages/dashboard/src/styles/tokens.css`.

| Token | Mission | Used for |
|---|---|---|
| `--bg-app` | `#0E1014` | Page background, `theme-color` |
| `--bg-surface` | `#161920` | Sidebar, cards |
| `--bg-raised` | `#1D212A` | Inputs, raised controls |
| `--bg-hover` | `#242935` | Hover state |
| `--border-default` | `#2A2F3A` | Borders, dividers |
| `--text-primary` | `#E7E9EE` | Body text, "rover" in the wordmark |
| `--text-secondary` | `#9AA1B0` | Secondary text |
| `--text-muted` | `#818897` | Hints and meta text (4.5:1 on every background). The wordmark keeps `#6B7282` for "QA" |
| `--accent-default` | `#4ADE9B` | Mark, primary buttons, OK states |
| `--status-info` | `#6CB6FF` | Info, links, second series |
| `--status-warn` | `#F5B14C` | Warnings |
| `--status-danger` | `#FF6B6B` | Errors, bugs |
| `--status-violet` | `#B69CFF` | Fourth series, personas |

The four dashboard themes, picked in **Settings → Appearance** (`[data-theme]` blocks in `tokens.css`):

| Theme | Background | Surface | Border | Text | Secondary | Accent | Second | Warn | Danger |
|---|---|---|---|---|---|---|---|---|---|
| Mission | `#0E1014` | `#161920` | `#2A2F3A` | `#E7E9EE` | `#9AA1B0` | `#4ADE9B` | `#6CB6FF` | `#F5B14C` | `#FF6B6B` |
| Mars | `#141110` | `#1E1917` | `#352C27` | `#F2E9E1` | `#B3A69B` | `#F0783C` | `#F2C46D` | `#F2C46D` | `#FF6B6B` |
| Signal | `#0D0F1A` | `#161A2B` | `#2A3050` | `#E8EAF6` | `#A1A7C4` | `#8B7CFF` | `#5EEAD4` | `#F5B14C` | `#FF6B8A` |
| Terrain | `#0F1513` | `#17201D` | `#2A3833` | `#E6EEEA` | `#9DB0A8` | `#F5B14C` | `#2DD4BF` | `#F5B14C` | `#FF6B6B` |

## Fonts

| Font | Weight | Used for |
|---|---|---|
| Geist | Bold (700), letter-spacing −3 % | "rover" in the wordmark |
| Geist | Regular to SemiBold | All dashboard text |
| Geist Mono | Regular (400), muted | "QA" in the wordmark, code, ids, numbers |

Both come from the [`geist`](https://www.npmjs.com/package/geist) npm package (SIL Open Font License). The lockup SVGs have the wordmark as outlines, so they need no font installed.

## Where the files live

```mermaid
flowchart LR
  SVG["SVGs<br/>docs/assets/brand/"] -- copy --> Pub["Dashboard public/<br/>favicon, app icon, mark"]
  Pub -- "pnpm brand:png" --> PNG["PNGs<br/>favicon-32, apple-touch-icon,<br/>icon-192, icon-512"]
  Pub -- "pnpm brand:png" --> Social["social-preview.png<br/>docs/assets/brand/"]
  Pub --> Manifest["manifest.webmanifest"]
```

| Asset | Path |
|---|---|
| Logo SVGs (source) | `docs/assets/brand/*.svg` |
| Social preview, 1280×640 | `docs/assets/brand/social-preview.png` |
| Favicon, app icons, manifest | `packages/dashboard/public/` |
| Mark and wordmark in the app | `packages/dashboard/src/components/Brand.tsx` |
| Colour tokens | `packages/dashboard/src/styles/tokens.css` |
| PNG generator | `packages/dashboard/scripts/brand-png.mjs` |
| Demo stills and clips | `docs/images/` ([list](images/README.md)) |
| Demo generator | `scripts/make-demos.sh` |

> [!NOTE]
> GitHub can't read the social preview from the repo. A maintainer uploads `social-preview.png` under **Settings → General → Social preview**.

## Demo images and clips

The README and docs show stills and short silent clips of the dashboard: the live feed, the map growing, a finding becoming an issue, Settings and the themes. [images/README.md](images/README.md) lists each one.

| Rule | Value |
|---|---|
| Stills | PNG, 1600×900, Mission theme |
| Clips | MP4 (H.264, 30 fps) + GIF fallback (12 fps, ≤ 2 MB), 5–20 s, no audio |
| Data | A run on the sample app only: no real hosts, IPs, emails or tokens |
| Total size | Under 12 MB for all of `docs/images/` |

Make them all again with one command (bash, repo root, a stack with a discovery run going):

```bash
ROVERQA_URL=<CONTROL_URL> ROVERQA_ADMIN_PASSWORD=<ADMIN_PASSWORD> DEMO_ISSUE_URL=<ISSUE_URL> bash scripts/make-demos.sh
```

- `<CONTROL_URL>`: the dashboard, e.g. `http://localhost:8640`.
- `<ADMIN_PASSWORD>`: `ROVERQA_ADMIN_PASSWORD` from `deploy/.env`.
- `<ISSUE_URL>`: an issue Rover filed for that run.

Scenes, options and troubleshooting: [images/README.md](images/README.md#regenerate-them).

## Regenerate the PNGs

Do this after changing any SVG in `packages/dashboard/public/`. Never edit the PNGs by hand.

1. Copy the changed SVG from `docs/assets/brand/` into the dashboard (bash, repo root):

   ```bash
   cp docs/assets/brand/<FILE>.svg packages/dashboard/public/
   ```

   - `<FILE>`: the SVG you changed, e.g. `rover-favicon`.

2. Render every PNG (bash, repo root). It uses Playwright's Chromium:

   ```bash
   pnpm --filter @roverqa/dashboard brand:png
   ```

3. Commit the SVG and the PNGs together.

## Check it works

```bash
pnpm --filter @roverqa/dashboard brand:png && git status --short packages/dashboard/public docs/assets/brand
```

You should see five `wrote …` lines, then the PNGs that changed. Open `docs/assets/brand/social-preview.png` to check the card.

## Troubleshooting

| Error | Fix |
|---|---|
| `Executable doesn't exist at …chromium…` | Install the browser: `pnpm --filter @roverqa/dashboard exec playwright install chromium`, or point `CHROMIUM_PATH` at an existing Chromium binary. |
| `ENOENT … geist/dist/fonts` | Dependencies aren't installed. Run `pnpm install` at the repo root. |
| `ENOENT … docs/assets/brand` | Run the script from a full checkout of the repo, not a copy of the dashboard folder. |
| Social preview shows a fallback font | The geist package changed its file layout. Check the font paths at the top of `brand-png.mjs`. |
| The new favicon doesn't show | Browsers cache favicons hard. Open the page in a private window. |
