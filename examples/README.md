# Examples

Sample apps to point Rover QA at. Each one runs in a container, starts from fixed demo data and can be reset, so every run starts from the same state.

| Example | What it is | Port |
|---|---|---|
| [`sample-app`](sample-app/README.md) | **TaskBoard**: a small task tracker (boards, tasks, projects, members, reports, settings). React SPA + Node API in one container. | 8080 |

## Run an example

1. Build and start TaskBoard (bash, from the repo root):

   ```bash
   docker build -t taskboard-sample examples/sample-app && docker run --rm -p 8080:8080 -e RESET_ENABLED=1 taskboard-sample
   ```

2. Check it works:

   ```bash
   curl -s http://localhost:8080/healthz
   ```

   You should see `{"ok":true}`.

Details, reset and troubleshooting: [sample-app/README.md](sample-app/README.md).
