# Demo images and clips

The screenshots and clips used in the README and the docs, and how to make them again. For maintainers refreshing them after a UI change.

Deeper: [brand.md](../brand.md#demo-images-and-clips) (where they're used, size rules).

## The assets

All of them come from a real run of an agent on the TaskBoard sample app, with the Mission theme. Clips have no audio.

### Stills (PNG, 1600×900)

| File | Shows | Scene |
|---|---|---|
| [`live-feed.png`](live-feed.png) | Live feed: an agent's step, its screenshot and its reasoning | `live` |
| [`map.png`](map.png) | Map: the screens the agents found and the transitions between them | `stills` |
| [`issue.png`](issue.png) | A filed GitHub issue with the evidence screenshots | `issue` |
| [`findings.png`](findings.png) | Findings: a confirmed finding with its repro attempts and issue | `stills` |
| [`settings-health.png`](settings-health.png) | Settings › Health with every check | `stills` |
| [`appearance-themes.png`](appearance-themes.png) | The four themes side by side: Mission, Mars, Signal, Terrain | `stills` |

### Clips (MP4 1600×900 at 30 fps, GIF 960 px wide at 12 fps)

| File | Shows | Scene |
|---|---|---|
| [`demo-live-feed.mp4`](demo-live-feed.mp4) / [`.gif`](demo-live-feed.gif) | The live feed while an agent explores (each new step held briefly) | `live` |
| [`demo-map-grows.mp4`](demo-map-grows.mp4) / [`.gif`](demo-map-grows.gif) | The map building up during a run (time-lapse) | `live` |
| [`demo-finding-to-issue.mp4`](demo-finding-to-issue.mp4) / [`.gif`](demo-finding-to-issue.gif) | A finding confirmed after 3 repros, then its GitHub issue | `finding` |
| [`demo-settings.mp4`](demo-settings.mp4) / [`.gif`](demo-settings.gif) | Health checks, then Add host and copying the join command | `settings` |
| [`demo-themes.mp4`](demo-themes.mp4) / [`.gif`](demo-themes.gif) | Settings › Appearance: Mission → Mars → Signal → Terrain | `themes` |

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
- `scripts/make-demos.sh` runs the recorder, then encodes: H.264 MP4 with a 0.3 s fade at both ends, a GIF fallback, and quantised PNGs.

## Regenerate them

1. Start the stack with the sample app and connect it to a scratch GitHub repo ([quickstart](../quickstart.md), [findings](../findings.md#steps)). Start a discovery run of 30 minutes or more with **Launch** in the sidebar ([start a run](../quickstart.md#start-a-run)).

2. Record and encode everything (bash, repo root, while the run explores):

   ```bash
   ROVERQA_URL=<CONTROL_URL> ROVERQA_ADMIN_PASSWORD=<ADMIN_PASSWORD> DEMO_ISSUE_URL=<ISSUE_URL> bash scripts/make-demos.sh
   ```

   - `<CONTROL_URL>`: the dashboard, e.g. `http://localhost:8640`.
   - `<ADMIN_PASSWORD>`: `ROVERQA_ADMIN_PASSWORD` from `deploy/.env`.
   - `<ISSUE_URL>`: an issue Rover filed, e.g. `https://github.com/<OWNER>/<REPO>/issues/<N>`.

3. To redo one part only, name its scenes: `live`, `stills`, `settings`, `themes`, `finding`, `issue`.

   ```bash
   ROVERQA_URL=<CONTROL_URL> ROVERQA_ADMIN_PASSWORD=<ADMIN_PASSWORD> bash scripts/make-demos.sh themes settings
   ```

4. Look at every still and at a contact sheet of every clip before you commit (next section).

| Variable | Default | What |
|---|---|---|
| `DEMO_LIVE_MINUTES` | `8` | How long the `live` scene watches the run (frames and map) |
| `MAP_SPEED` | `1` | Extra speed-up for the map time-lapse |
| `LIVE_FROM`, `LIVE_TO` | the last 20 frames | Which live-feed frames make the clip; the last one is also `live-feed.png`. Pick a stretch where the agent hits a bug |
| `ENCODE_ONLY` | empty | `1`: encode the frames already in `WORK` again without recording |
| `GIF_WIDTH` | `960` | GIF width in px |
| `WORK` | `/tmp/roverqa-demos` | Frames and intermediate files |
| `CHROMIUM_PATH` | Playwright's | Another Chromium binary |

> [!WARNING]
> Every frame ends up in a public repo. Use test data only, and check that no host names, IPs, emails of real people or tokens are visible.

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
| `no findings yet` | The `finding` scene needs a confirmed finding with an issue. Let the run go on, or start a longer one. |
| `set DEMO_ISSUE_URL …` | The `finding` and `issue` scenes need the URL of a filed issue. |
| `gh: … HTTP 404` | Your `gh` login can't read that repo. Run `gh auth login` with an account that can. |
| A GIF is over 2 MB | Lower `GIF_WIDTH` (e.g. `800`) or shorten the scene. |
| `Executable doesn't exist at …chromium…` | `pnpm --filter @roverqa/dashboard exec playwright install chromium`, or set `CHROMIUM_PATH`. |
