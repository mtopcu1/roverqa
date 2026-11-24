# TaskBoard sample app

TaskBoard is a small task tracker (boards, tasks, projects, members, reports, settings) that Rover QA is tested against. This folder holds its API server and seeded demo data. The web UI, the Docker image and the smoke tests come in the next change.

```mermaid
flowchart LR
  Client -- "/api/*" --> Server["Node server<br/>(server/)"]
  Server --> Store[("In-memory store<br/>seeded from src/shared/seed.ts")]
  Reset["POST /__reset<br/>(RESET_ENABLED=1)"] --> Store
```

## Before you start

- Node 22.18 or newer (it runs the TypeScript sources directly).

## Run the API

1. Install dependencies (bash, in `examples/sample-app`):

   ```bash
   npm ci
   ```

2. Start the server with the reset endpoint enabled:

   ```bash
   PORT=8787 RESET_ENABLED=1 npm start
   ```

## Check it works

```bash
curl -s http://localhost:8787/healthz
```

You should see `{"ok":true}`. Run the unit tests with `npm test`.

## Troubleshooting

| Problem | Fix |
|---|---|
| `Unknown file extension ".ts"` | Use Node 22.18 or newer. |
| `POST /__reset` returns `404` | Start the server with `RESET_ENABLED=1`. |
| `EADDRINUSE` | Another process uses the port. Set `PORT=<OTHER_PORT>`. |
