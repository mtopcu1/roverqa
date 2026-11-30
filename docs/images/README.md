# Demo images and clips

The screenshots and clips used in the README and the docs, and how to make them again. For maintainers refreshing them after a UI change.

Deeper: [brand.md](../brand.md#demo-images-and-clips) (where they're used, size rules).

## The assets

All of them come from a real run on the TaskBoard sample app, with the Mission theme. Clips have no audio. Where a section has a clip, the README and the docs show only the clip, as a looping GIF that opens the MP4 when clicked; the stills are for pages without a clip and for linking ([clips in the docs](#clips-in-the-docs)).

### Stills (PNG, 1600×900)

| File | Shows | Scene |
|---|---|---|
| `launch.png` | The Launch sheet: what, who (two personas), where (hosts and their slot squares) | `launch` |
| `agent-view.png` | Live feed of one agent: the app inside the agent, the click, the thinking, the steps | `agent` |
| [`live-feed.png`](live-feed.png) | Live feed: an agent's step, its screenshot and its reasoning | `live` |
| [`map.png`](map.png) | Map: the screens the agents found and the transitions between them | `stills` |
| `queue.png` | Queue: what runs now, what is queued, explore and discovery jobs | `queue` |
| `finding-repro.png` | A confirmed finding: layer badge, status line, the direct path first | `repro` |
| [`findings.png`](findings.png) | Findings: a filed finding with its lifecycle and issue | `stills` |
| [`issue.png`](issue.png) | A filed GitHub issue with the evidence screenshots | `issue` |
| `personas.png` | Personas: cards with avatars, habit chips and counts | `personas` |
| [`settings-health.png`](settings-health.png) | Settings › Health with every check | `stills` |
| [`appearance-themes.png`](appearance-themes.png) | The four themes side by side: Mission, Mars, Signal, Terrain | `themes` |
| `usage.png` | Usage: account limits, Rover's share with its list price, the burn-rate forecast | `usage` |

### Clips (MP4 1600×900 at 30 fps, GIF 960 px wide at 12 fps)

Every clip is `demo-<NAME>.mp4` plus `demo-<NAME>.gif`, both committed here.

| `<NAME>` | Shows | Scene |
|---|---|---|
| `live-feed` | The live feed while an agent explores (each new step held briefly). Its GIF tops the README | `live` |
| `map-grows` | The map building up during a run (time-lapse) | `live` |
| `launch` | Launch button → the Launch sheet → a second persona → Launch → the new run on Runs | `launch` |
| `agent` | One agent watched live, Action and After views, an older step, Follow live | `agent` |
| `queue` | The queue row by row, then Watch live on the running finding | `queue` |
| `repro` | A confirmed finding: layer badge, direct path, then the full path opened | `repro` |
| `finding-to-issue` | A filed finding, then its GitHub issue | `finding` |
| `personas` | Persona cards, a habit chip, one persona's edit sheet (closed without saving) | `personas` |
| `settings` | Health checks, then Add host and copying the join command | `settings` |
| `themes` | Settings › Appearance: Mission → Mars → Signal → Terrain, then the Overview | `themes` |
| `usage` | Usage: the list price, the forecast, 7 days → 30 days, usage per persona | `usage` |

### Clips in the docs

GitHub shows no player for a video committed to the repo, so a page shows the clip's GIF inline, looping, and the GIF links to the MP4. In `README.md`:

```html
<a href="docs/images/demo-<NAME>.mp4"><img src="docs/images/demo-<NAME>.gif" width="800" alt="Clip: <WHAT_IT_SHOWS>"></a>
```

- In `docs/*.md`, the paths are relative: `images/demo-<NAME>.mp4` and `images/demo-<NAME>.gif`.
- `width="800"` for a clip on its own, `width="400"` for two side by side in a table.
- `<WHAT_IT_SHOWS>`: one sentence on what the clip shows, for screen readers.

The clips sit in `README.md` and in `docs/quickstart.md`, `docs/findings.md`, `docs/personas.md` and `docs/settings.md`. List them (bash, repo root):

```bash
grep -rn -- 'images/demo-' README.md docs
```

## How they're made

```mermaid
flowchart LR
  Stack["Running stack<br/>+ a discovery run"] --> Rec["record.mjs<br/>Playwright, frame by frame"]
  Issue["Filed issue<br/>(gh api)"] --> Rec
  Rec --> Frames["frames + durations<br/>/tmp/roverqa-demos"]
  Frames -- ffmpeg --> MP4["MP4 + GIF"]
  Rec -- pngquant --> PNG["Stills"]
```

- `scripts/demos/record.mjs` drives the dashboard in Chromium at 1600×900, draws a cursor and moves it smoothly, and writes one frame per change with its duration. Masked secret hints are blurred.
- The join token in the Add host clip is replaced with a placeholder before it reaches the page.
- `scripts/demos/issue-page.mjs` renders the issue the way GitHub does (GitHub's Markdown API, the evidence images downloaded with your `gh` login), so a private scratch repo works.
- `scripts/make-demos.sh` runs the recorder, then encodes: H.264 MP4 with a 0.3 s fade at both ends, a GIF fallback (ffmpeg, then `gifsicle`), and quantised PNGs (`pngquant` when installed).

## Regenerate them

1. Start the stack with the sample app in **App inside the agent** mode (`deploy/app-inside-agent.yml`). The `agent` scene then shows the app running inside the agent. Connect it to a scratch GitHub repo ([quickstart](../quickstart.md), [findings](../findings.md#steps)). Start a discovery run of 30 minutes or more with **Launch**. The `repro` and `finding` scenes need a confirmed and a filed finding, the `queue` scene a finding in its repro.

2. Record and encode everything (bash, repo root, while the run explores):

   ```bash
   ROVERQA_URL=<CONTROL_URL> ROVERQA_ADMIN_PASSWORD=<ADMIN_PASSWORD> DEMO_ISSUE_URL=<ISSUE_URL> bash scripts/make-demos.sh
   ```

   - `<CONTROL_URL>`: the dashboard, e.g. `http://localhost:8640`.
   - `<ADMIN_PASSWORD>`: `ROVERQA_ADMIN_PASSWORD` from `deploy/.env`.
   - `<ISSUE_URL>`: an issue Rover filed, e.g. `https://github.com/<OWNER>/<REPO>/issues/<N>`.

3. To redo one part only, name its scenes: `live`, `stills`, `launch`, `agent`, `personas`, `queue`, `repro`, `usage`, `settings`, `themes`, `finding`, `issue`. The `launch` scene really starts a run with the personas it ticks.

   ```bash
   ROVERQA_URL=<CONTROL_URL> ROVERQA_ADMIN_PASSWORD=<ADMIN_PASSWORD> bash scripts/make-demos.sh themes settings
   ```

4. Look at every still and at a contact sheet of every clip before you commit (next section), then commit the stills, the MP4s and the GIFs ([clips in the docs](#clips-in-the-docs)).

| Variable | Default | What |
|---|---|---|
| `DEMO_LIVE_MINUTES` | `8` | How long the `live` scene watches the run (frames and map) |
| `DEMO_AGENT` | the first agent that isn't on a repro | Agent name the `agent` scene watches |
| `DEMO_AGENT_SECONDS` | `12` | How long the `agent` scene watches before it clicks around |
| `DEMO_MISSION` | `Create a task, then find it again with search` | The mission the `launch` scene types |
| `DEMO_FIXTURES` | empty | `1`: dry run on the dashboard's sample data, no stack needed ([dry run](#dry-run-on-the-sample-data)) |
| `OUT` | `docs/images` | Where the encoded files go |
| `MAP_SPEED` | `1` | Extra speed-up for the map time-lapse |
| `LIVE_FROM`, `LIVE_TO` | the last 20 frames | Which live-feed frames make the clip; the last one is also `live-feed.png`. Pick a stretch where the agent hits a bug |
| `ENCODE_ONLY` | empty | `1`: encode the frames already in `WORK` again without recording |
| `GIF_WIDTH` | `960` | GIF width in px |
| `WORK` | `/tmp/roverqa-demos` | Frames and intermediate files |
| `CHROMIUM_PATH` | Playwright's | Another Chromium binary |

> [!WARNING]
> Every frame ends up in a public repo. Use test data only, and check that no host names, IPs, emails of real people or tokens are visible.

## Dry run on the sample data

Checks that every scene still finds its buttons after a UI change, without a stack. It records against the dashboard's sample-data build, renders a built-in sample issue and writes to a scratch folder, so `docs/images` stays untouched. Don't commit its output.

1. Build and serve the sample-data dashboard (bash, repo root):

   ```bash
   pnpm --filter @roverqa/dashboard build:fixtures && pnpm --filter @roverqa/dashboard preview:fixtures
   ```

2. In a second shell, record and encode every scene (bash, repo root):

   ```bash
   DEMO_FIXTURES=1 DEMO_LIVE_MINUTES=1 WORK=/tmp/roverqa-demos-dry OUT=/tmp/roverqa-demos-dry/out bash scripts/make-demos.sh
   ```

Each clip scene prints `<frames> frames, <seconds> s`, and every file of the tables above lands in `/tmp/roverqa-demos-dry/out`. A scene whose button moved fails with the locator it waited for.

## Check it works

A contact sheet with one frame per second of a clip (bash, repo root):

```bash
ffmpeg -loglevel error -y -i docs/images/demo-settings.mp4 -vf "fps=1,scale=400:-1,tile=4x4" /tmp/sheet.png && du -h docs/images/*
```

Open `/tmp/sheet.png`. Each GIF must stay under 2 MB, all assets together under 12 MB.

## Troubleshooting

| Error | Fix |
|---|---|
| `set ROVERQA_ADMIN_PASSWORD` | Export the admin password from `deploy/.env` in the same command. |
| `no filed finding yet` | The `finding` scene needs a filed finding. Let the run go on, or start a longer one. |
| `set DEMO_ISSUE_URL …` | The `finding` and `issue` scenes need the URL of a filed issue. |
| `no confirmed finding yet` | The `repro` scene needs a confirmed finding. Let the run go on. |
| `locator.waitFor: Timeout 15000ms exceeded` | The UI changed under that scene: look for the `data-testid` it names in `packages/dashboard/src`. |
| `gh: … HTTP 404` | Your `gh` login can't read that repo. Run `gh auth login` with an account that can. |
| A GIF is over 2 MB | Lower `GIF_WIDTH` (e.g. `800`) or shorten the scene. |
| `Executable doesn't exist at …chromium…` | `pnpm --filter @roverqa/dashboard exec playwright install chromium`, or set `CHROMIUM_PATH`. |
