# TaskBoard sample app

TaskBoard is a small task tracker (boards, tasks, projects, members, reports, settings) that Rover QA is tested against. It's the target for the end-to-end tests, the docs and the public demo. It runs as one container on port 8080 and starts from the same demo data every time.

```mermaid
flowchart LR
  Browser -- "HTTP :8080" --> Server["Node server<br/>(server/)"]
  Server -- "static files" --> SPA["React SPA<br/>(dist/)"]
  Server -- "/api/*" --> Store[("In-memory store<br/>seeded from src/shared/seed.ts")]
  Reset["POST /__reset<br/>(RESET_ENABLED=1)"] --> Store
```

| Part | Tech |
|---|---|
| UI | React 19 + React Router, built with Vite |
| API | Plain Node `http` server, no runtime dependencies; Node runs the TypeScript directly |
| Data | In memory, rebuilt from a fixed seed on every start and on every reset |

## Before you start

- Docker, for the container.
- Node 22.18 or newer, only for local development and tests.

## Run it with Docker

1. Build the image (bash, from the repo root):

   ```bash
   docker build -t taskboard-sample examples/sample-app
   ```

2. Start the container:

   ```bash
   docker run --rm -p 8080:8080 -e RESET_ENABLED=1 taskboard-sample
   ```

   Leave out `-e RESET_ENABLED=1` if you don't want the reset endpoint (it's off by default).

3. Open <http://localhost:8080> and sign in with the demo account:

   | Email | Password |
   |---|---|
   | `alex@taskboard.test` | `demo1234` |

## Check it works

```bash
curl -s http://localhost:8080/healthz
```

You should see `{"ok":true}`. `docker ps` shows the container as `healthy` after a few seconds.

## Reset to the demo data

The data lives in memory, so **every container start begins from the seed**. To reset a running container without restarting it:

```bash
curl -s -X POST http://localhost:8080/__reset
```

You should see `{"ok":true}`. All data goes back to the seed and every session is signed out.

> [!NOTE]
> `POST /__reset` only exists when the container runs with `RESET_ENABLED=1`. Without it the endpoint answers `404`.

## How Rover uses it

```mermaid
sequenceDiagram
  participant Rover as Rover agent
  participant App as TaskBoard container
  Rover->>App: start a fresh container (or POST /__reset)
  App-->>Rover: GET /healthz → {"ok":true}
  Rover->>App: uses the UI through the screen only
  Note over Rover,App: same seed + same steps → same screens
```

- **Fresh state for every job:** each agent gets its own container, or calls `/__reset` before a job.
- **Deterministic:** fixed seed, fixed app date (`2026-11-20`), no random data, so the same steps always lead to the same screens.
- **Realistic:** about 20 screens and dialogs, a light and a dark theme, and validation and empty states, like a real product.

## Timing controls

Two controls on every task page behave the same way every time, so Rover's grace-period checks ([findings.md](../../docs/findings.md#slow-response-and-no-reaction)) have a known answer:

| Control | Behaviour | Rover should report |
|---|---|---|
| **History** | Opens its dialog 2 s after the click, with no spinner meanwhile | **Slow response** (over the 1 s default limit) |
| **Watch** | Never reacts, however often it is clicked | **No reaction** |

> [!NOTE]
> These are planted on purpose. Don't "fix" them: the end-to-end test expects both findings.

## Develop locally

1. Install dependencies (bash, in `examples/sample-app`):

   ```bash
   npm ci
   ```

2. Start the API with auto-reload (port 8787, reset enabled):

   ```bash
   npm run dev:api
   ```

3. In a second terminal, start the UI (Vite on port 5173, proxies `/api` to 8787):

   ```bash
   npm run dev
   ```

## Tests

| Command (in `examples/sample-app`) | What it checks |
|---|---|
| `npm run typecheck` | TypeScript for UI, server and tests |
| `npm test` | API and seed unit tests (`node --test`, no browser) |
| `npx playwright install chromium` | One-time browser download for the smoke test |
| `npm run test:e2e` | Builds the app, starts it on port 8090, checks that every screen and dialog loads and that the reset works |
| `BASE_URL=http://localhost:8080 npm run test:e2e` | The same smoke test against a running container (needs `RESET_ENABLED=1`) |

## Troubleshooting

| Problem | Fix |
|---|---|
| `curl: (7) Failed to connect` | The container isn't running or the port isn't published. Check `docker ps` and the `-p 8080:8080` flag. |
| `POST /__reset` returns `404` | Start the container with `-e RESET_ENABLED=1`. |
| The browser shows the sign-in page after a reset | Expected: a reset signs everyone out. Sign in again. |
| `npm start` fails with `Unknown file extension ".ts"` | Use Node 22.18 or newer (it runs TypeScript without a build step). |
| `npm start` shows a blank page or `Not found.` | Build the UI first: `npm run build`. |
| Playwright: `Executable doesn't exist` | Run `npx playwright install chromium`. |
| `EADDRINUSE` | Another process uses the port. Set `PORT=<OTHER_PORT>` or stop the other process. |

## Reference

### Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | HTTP port |
| `HOST` | `0.0.0.0` | Interface to listen on |
| `RESET_ENABLED` | `0` | `1` enables `POST /__reset` |
| `STATIC_DIR` | `dist` next to `server/` | Folder with the built UI |

### Demo data

| What | Count | Notes |
|---|---|---|
| Projects (boards) | 4 | Website redesign (`WEB`), Mobile app (`MOB`), Marketing launch (`MKT`), Customer onboarding and knowledge base migration (`KB`) |
| Tasks | 47 | Statuses To do / In progress / Review / Done, priorities, due dates, estimates, comments |
| Members | 6 | All active; `alex@taskboard.test` is the owner. Every member's password is `demo1234`. |
| Labels | 7 | Bug, Feature, Design, Docs, Research, Security, Compliance |

### Screens

| Area | Screens and dialogs | URL |
|---|---|---|
| Sign in | Sign in | `/signin` |
| Board | Board overview, New task dialog, Clear completed | `/board?project=<id>` |
| Tasks | List (search, sort, delete with undo), No results, Detail, New task, Edit task, Delete confirmation | `/tasks`, `/tasks/<id>`, `/tasks/<id>/edit` |
| Projects | List, Detail (star), Project settings | `/projects`, `/projects/<id>`, `/projects/<id>/settings` |
| Members | List, Invite dialog, Remove confirmation | `/members` |
| Reports | Overview, Workload, CSV and PDF export | `/reports`, `/reports/workload` |
| Search | Search results | `/search?q=<text>` |
| Settings | Profile, Labels (+ New label, Delete label), Appearance (theme), Preferences (date format, weekly summary) | `/settings/<tab>` |
| Other | Keyboard shortcuts dialog (`?`), Page not found | any |

### HTTP endpoints

| Method and path | Purpose |
|---|---|
| `GET /healthz` | Health check for Docker and Rover |
| `POST /__reset` | Back to the seed (only with `RESET_ENABLED=1`) |
| `POST /api/login` | Sign in, returns a bearer token |
| `GET /api/bootstrap` | Everything the UI needs after sign-in |
| `/api/tasks`, `/api/members`, `/api/labels`, `/api/me` | Create, update and delete for the UI |
| `POST /api/tasks/<id>/restore` | Undo a task delete |
| `PATCH /api/projects/<id>`, `POST` and `DELETE /api/projects/<id>/star` | Project settings and stars |
| `DELETE /api/projects/<id>/completed` | Clear the project's done tasks |
| `POST /api/exports`, `GET /api/exports/<id>`, `GET /api/exports/<id>/file` | Start a CSV or PDF export, poll its progress, download it |
| `PUT /api/me/settings` | Date format and weekly summary; sends a confirmation email |
