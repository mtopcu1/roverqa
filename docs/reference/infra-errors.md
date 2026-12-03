# Infrastructure errors

Reference for contributors and coding agents. What happens when a model service Rover depends on (the vision endpoint or the brain) refuses or doesn't answer, or the target app doesn't answer at job start. User-facing fixes: [troubleshooting.md](../troubleshooting.md).

Code: `packages/shared/src/model/infra.ts`.

## The rule

A refusal by a model service says nothing about the app under test. So it is never turned into an app finding, a "couldn't find the element" or a broken path, and it is never swallowed.

| Where it happens | What it becomes |
|---|---|
| A step (`look`, `act`, …) | `Step.result.status: infra_error`, with `Step.result.infra_error` |
| A repro attempt | `ReproAttempt.outcome: infra_error`, with `ReproAttempt.infra_error`. Never counts for the verdict. |
| An attempt of a checker's plan | The step or measurement it failed on is recorded as unknown, with the service that failed |
| The job | Ends `blocked` (`JobStatus`), with `Job.infra_error`. Never `completed`. |
| The run | Budget or auth: the run's queue is held ([Circuit breaker](#circuit-breaker)). A run whose jobs all ended `blocked` or `failed` ends `failed` with `end_reason: infra_error`. |

## The error

`InfraError`:

| Field | Meaning |
|---|---|
| `service` | `vision` (Rover's own calls and the hands' locate and planning), `brain`, or `app` (the [target app at job start](#the-target-app-at-job-start)) |
| `kind` | See the table below |
| `http_status` | What the service answered; `null` for a timeout, a network error or a CLI error |
| `provider_message` | What the provider said, masked, at most 500 characters |
| `endpoint` | The vision endpoint id, the brain model, or the app's URL; `null` when unknown |
| `retry_at` | When the refusal lifts, when the provider said so (a usage limit's reset); else `null` |
| `at` | When it happened |

| `kind` | Typical answer | Holds the run's queue |
|---|---|---|
| `budget` | `402`, a key's spending limit, a usage limit until a reset time | Yes |
| `auth` | `401`, `403` | Yes |
| `rate_limit` | `429`, still after the retries | No |
| `server` | `5xx`, an answer without a result, still after the retries | No |
| `timeout` | No answer within the endpoint's `request_timeout_ms` | No |
| `network` | Connection refused, DNS, reset | No |

`infraErrorLine()` writes one line for summaries and logs: `vision budget (402): Insufficient credits`.

## Circuit breaker

A budget or auth refusal won't go away by trying again, and every other job of the run would hit it too. So on a run's first one, control holds the run's queue.

```mermaid
stateDiagram-v2
  [*] --> Running
  Running --> Held: a job ends blocked (budget or auth)
  Held --> Running: preflight passes, or Resume
  Held --> Stopped: Stop
  Running --> [*]: last job ends
```

| While held | |
|---|---|
| `Run.queue_hold` | The refusal (`infra_error`), the job that hit it, when, and the last automatic preflight |
| Queued jobs of the run | Don't start; their wait reason is `run_held` |
| Running jobs | Go on. Each ends on its own when it hits the refusal too. |
| The run | Doesn't end while held, so it can be resumed |
| Health | The `queue` row fails and names the held runs |

The hold lifts in one of two ways:

- **Resume**: `POST /runs/{run_id}/resume` (the Resume button on the run). Clears the hold and queues the run's `blocked` jobs again.
- **Automatically**: while a run is held, control runs the preflight of its endpoint every few minutes (or waits for the refusal's `retry_at`). Once it passes, the run resumes as if Resume was pressed.

## The target app at job start

The agent loads the app's URL before a job's first session, with a 15 s timeout (`APP_REACH_TIMEOUT_MS`, `packages/agent/src/app-reach.ts`). A reset URL that doesn't answer counts the same. Rover then didn't test the app, so the job doesn't report a finding about a dead app.

| What happened | `kind` | The job |
|---|---|---|
| Connection refused, DNS, reset | `network` | `blocked`: `app network: …` |
| No answer within 15 s | `timeout` | `blocked`: `app timeout: …` |
| The app answered, even with an error status | (none) | Goes on to the reset and the session |

An app error never holds the run's queue: other jobs may reach the app from another host. Control adds the failure to the app's row on **Settings → Health** ([app health](hosts.md#app-health)).

## Budget preflight

Before a run starts, control checks the balance of every vision endpoint the run may use (the project's insight endpoint and its fallbacks).

| Balance | `BudgetCheck.status` | The run |
|---|---|---|
| Above `min_balance_usd` | `ok` | Starts |
| At or below `min_balance_usd`, above 0 | `warn` | Starts, with the warning |
| At or below 0, or the key is refused | `fail` | Refused |
| The provider reports no balance, or didn't answer | `unknown` | Starts |

`VisionEndpoint.min_balance_usd` sets the minimum per endpoint (default 1 USD). `RunPreflight.ok` is false when any check fails.

How control reads the balance (`packages/control/src/runs/preflight.ts`), relative to the endpoint's base URL, with the endpoint's key and a 10 s timeout:

| Call | Answer read | Balance |
|---|---|---|
| `GET /credits` | `data.total_credits`, `data.total_usage` | Credits minus usage |
| `GET /key` (when `/credits` gives none) | `data.limit_remaining`, `data.limit` | What is left of the key's limit; none when `limit` is `null` |

These are the shapes OpenRouter-style providers answer. A `402` counts as a balance of 0, and a `401` or `403` from `/key` as a refused key. Any other answer, or none, is `unknown`.

`POST /projects/{project_id}/runs/preflight` runs the checks without starting anything. `startRun` runs them too and answers `409 conflict`, with the checks as `details`, when one fails.

## Troubleshooting

| Error | Fix |
|---|---|
| Job `blocked`: `vision budget (402): …` | Top up the provider account, then resume the run. |
| Job `blocked`: `vision auth (401): …` | Fix the endpoint's API key secret (Settings → Secrets), then resume the run. |
| Job `blocked`: `brain budget: …` | The Claude usage limit is reached. Wait for its reset, then resume the run. |
| Job `blocked`: `app network: …` or `app timeout: …` | The agent couldn't reach the target app. Check **Settings → Health → Target app**, start the app or fix its URL, then start the run again. |
| Job `blocked`: `vision rate limit (429): …` or `vision server (503): …` | The provider is busy or down. Set a fallback endpoint, or start the run again later. |
