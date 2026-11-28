# @roverqa/agent

The Rover QA agent: it runs one test session against a web app and reports everything to control. Claude (the brain) decides what to do from text only; Midscene and a vision model do the looking and clicking.

```mermaid
flowchart LR
  Control[control] -- job.assign --> Run[roverqa-agent run]
  Run -- claude -p, resumed --> Brain[Claude Code CLI]
  Brain -- MCP stdio --> Mcp[roverqa-agent mcp]
  Mcp -- local bridge --> Run
  Run -- Playwright + Midscene --> App[app under test]
  Run -- one image per call --> Vision[vision model]
  Run -- steps, observations, usage --> Control
```

| Command | What it does |
|---|---|
| `roverqa-agent run` | Connects to control, takes one job at a time, starts Chromium + Midscene and the brain, reports steps until the job ends |
| `roverqa-agent mcp` | The stdio MCP server the brain talks to. `run` starts it for Claude; you never start it yourself |
| `roverqa-agent doctor` | Checks the vision endpoint, Claude CLI, Chromium and control, with a fix per failed row |

> [!NOTE]
> The brain never receives images. Every MCP tool answers with text, and a test fails if image data could leave.

## Before you start

- Node 22 and pnpm (see the repo root `README.md`).
- The Claude Code CLI (`claude`) installed. Rover QA does not include it, not in the agent image either: [add it](../../docs/quickstart.md#add-the-claude-cli-to-the-agent-image). Without it, a job fails at once with `Claude CLI not found on this agent`. The token comes from control with each job: store it once in **Settings → Secrets** as `CLAUDE_CODE_OAUTH_TOKEN` ([docs/settings.md](../../docs/settings.md#steps)). Rover never logs in for you.
- An agent token from control (`scope: "agent"`, see below).
- An OpenAI-compatible vision endpoint serving an **instruct** VL model with ≥ 24k context (see [docs/vision-model-setup.md](../../docs/vision-model-setup.md)).

## Steps

1. Install the dependencies and the browser (bash, in the repo root):

   ```bash
   pnpm install && pnpm --filter @roverqa/agent exec playwright install --with-deps chromium
   ```

2. Point the agent at control, the app and the vision model (bash):

   ```bash
   export ROVERQA_CONTROL_URL=<CONTROL_URL>
   export ROVERQA_AGENT_TOKEN=<AGENT_TOKEN>
   export ROVERQA_APP_URL=<APP_URL>
   export ROVERQA_VISION_BASE_URL=<VISION_BASE_URL>
   export ROVERQA_VISION_MODEL=<VISION_MODEL>
   ```

   - `<CONTROL_URL>`: control's URL as this machine reaches it, e.g. `http://localhost:8640`.
   - `<AGENT_TOKEN>`: an agent token. Create one like an [API token](../../docs/settings.md#get-an-api-token), with `"scope":"agent"` instead of `"api"`.
   - `<APP_URL>`: where the app under test answers, e.g. `http://localhost:3000`.
   - `<VISION_BASE_URL>`, `<VISION_MODEL>`: only for `doctor`; jobs get the vision config from control.

3. Check the machine (bash):

   ```bash
   pnpm --filter @roverqa/agent cli doctor
   ```

4. Start the agent (bash). `--once` exits after one job:

   ```bash
   pnpm --filter @roverqa/agent cli run --once
   ```

## Check it works

Run the local smoke test: a mock control, the built-in test page, your real `claude` CLI and your vision endpoint, for 2 minutes (bash):

```bash
ROVERQA_VISION_BASE_URL=<VISION_BASE_URL> ROVERQA_VISION_MODEL=<VISION_MODEL> pnpm --filter @roverqa/agent smoke 2
```

You should see `connected to control`, a few `deep-locate` lines, and at the end a JSON summary with `"steps"` above 0 and `"invalid_frames": 0`.

The unit and contract tests need no network and no browser (the browser test is skipped when Chromium is missing):

```bash
pnpm --filter @roverqa/agent test
```

## How a step is recorded

| Rule | Where |
|---|---|
| Near-identical screenshot (perceptual hash distance ≤ 2) → no describe call, description reused | `src/host/session.ts` `observe()` |
| Every vision call is stateless with exactly one image; Midscene requests are checked and trimmed | `src/vision/client.ts`, `src/runtime/vision-guard.ts` |
| Targets under 50 px get a second, cropped locate pass that may only nudge the first hit | `src/vision/checks.ts` `deepLocate()` |
| Plan screenshots where navigation happened are identified too (screens passed through) | `src/host/session.ts` `act()` |
| Credentials are typed from `{{cred:name}}` and never recorded | `src/host/session.ts`, `src/runtime/dump.ts` |
| Fields a credential was typed into are blurred in every stored screenshot (before upload and before describe) | `src/masking/` |
| `secret:` refs (Claude token, vision key) arrive with the job, stay in memory and go only to the `claude` child's env | `src/util/secrets.ts`, `src/job.ts` |
| Durable frames go to a disk buffer first and are resent after a reconnect | `src/transport/outbox.ts`, `src/transport/client.ts` |
| `report_suspect` runs the gate: a yes/no symptom check (crop around the last target, then full screen) plus the last act's verification | `src/repro/gate.ts` |
| Repro jobs replay recorded actions on a fresh app per attempt; AI-located steps from a break, then a brain-guided attempt | `src/repro/runner.ts`, `src/repro/replay.ts` |
| Every act's effect is checked by pixel diff; no effect → one deep-locate retry → `act_failed` | `src/explore/diff.ts`, `src/explore/verify.ts` |
| Acts with several goals are rejected with a hint | `src/explore/goals.ts` |
| Tried elements are reported as exit / local / inert / dead-control candidate | `src/host/session.ts` `reportElementOutcome()` |
| Routes replay recorded flows; intermediate stops get one yes/no check instead of a describe | `src/host/session.ts` `routeTo()` |

How the exploration loop works (shortlist → pick → route → checklist): [docs/reference/exploration.md](../../docs/reference/exploration.md). Agents on hosts: [docs/agent-hosts.md](../../docs/agent-hosts.md).

## Troubleshooting

| Error | Fix |
|---|---|
| `run: the agent token is missing` | Set `ROVERQA_AGENT_TOKEN` (or the variable named in `agent_token_ref`). |
| `control rejected the agent: bad_token` | The token was revoked or mistyped; create a new one (`POST /api/v1/tokens` with `"scope":"agent"`). |
| `control disconnected (...); buffering locally` | Control is unreachable. The agent keeps working and resends from `ROVERQA_BUFFER_DIR` once it is back. |
| `Vision model is instruct (no thinking)` fails in doctor | Serve an Instruct VL model; thinking variants cost seconds per call. |
| `Vision context` fails in doctor | Raise the server context to 32k (vLLM `--max-model-len`, Ollama `OLLAMA_CONTEXT_LENGTH`). |
| Brain text shows `act_failed` often | The clicks miss: check locate accuracy in `doctor`, keep `crop_when_region_known` on. See [docs/reference/exploration.md](../../docs/reference/exploration.md). |
| `Rejected: this act() has N goals` | Expected for chained instructions; the brain retries with one goal. |
| `Cannot find package '@playwright/test'` | Import Midscene from `@midscene/web/playwright/agent`, not `@midscene/web/playwright`. |
| Infobar visible in screenshots | Chromium runs with `--no-sandbox --test-type`; don't remove `--test-type`. |

## Reference

| Variable | Default | Meaning |
|---|---|---|
| `ROVERQA_CONTROL_URL` | none | Control URL the agent dials out to |
| `ROVERQA_AGENT_TOKEN` | none | Agent token |
| `ROVERQA_APP_URL` | `APP_READY` if it is a URL | App under test |
| `ROVERQA_AGENT_NAME` | host name | Name shown in the dashboard |
| `ROVERQA_BUFFER_DIR` | `./rover-buffer` | Disk buffer for unacked frames and blobs |
| `ROVERQA_CLAUDE_BIN` | `claude` | Path to the Claude CLI |
| `ROVERQA_HEADFUL` | unset | `1` shows the browser window |
| `ROVERQA_VISION_*` | none | `BASE_URL`, `MODEL`, `API_KEY`, `FAMILY`, `CONTEXT` for `doctor` and the smoke run |
| `ROVERQA_DOCTOR_PER_JOB` | unset | `1`: doctor skips what control hands out per job (vision, Claude token). Set by agent hosts |
| `CLAUDE_CODE_OAUTH_TOKEN` | unset | Fallback for agents started by hand when control has no Claude secret. Prefer **Settings → Secrets** |

Known gaps in this version: the `stop_hook` continuation mode runs as `resume`.
