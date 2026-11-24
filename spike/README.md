# Spike S0 (throwaway)

Proves the core loop before the real build. Results are in [REPORT.md](REPORT.md). This code is not the product.

```
spike/
  mcp/server.ts        MCP server: look(), act(), report_finding(); auto step logger (SQLite + JSONL)
  mcp/vision.ts        structural screen description (vision model), prompts
  mcp/matcher.ts       e5 embedding + nearest-screen matcher
  docker/              (the target app's Dockerfile is kept outside this repo)
  scripts/             app reset, browser on Xvfb, usage sampler, discovery run loop, smoke tests
  analysis/            numbers for the report: analyze, taps review sheet, routes + stability experiments, rematch
  persona.md           the discovery persona (Claude system prompt)
```

## Run it

1. Start Xvfb on `:30`, and build and start the target. `scripts/reset-app.sh` expects a target image `roverqa-spike/target:s0` and serves it on `127.0.0.1:18080`.
2. Copy `.env.spike.example` to `.env.spike` and set the Ollama host.
3. `npm ci`, then `scripts/run-discovery.sh 60`. Output goes to `$SPIKE_OUT` (default `/root/spike-s0/run`).
4. `npx tsx analysis/analyze.ts /root/spike-s0/run`.

The brain is the logged-in `claude` CLI (`claude -p`, Sonnet, only the rover MCP tools, memory off).
