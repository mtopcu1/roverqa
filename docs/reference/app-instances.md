# App instances and fresh start

How control hands each job its own copy of the app under test, and how the agent resets it before every session. User doc: [app-modes.md](../app-modes.md#one-app-per-agent).

## Model

An **app instance** is one copy of the app, configured on the project's target (`target.instances`, `AppInstance` in `packages/shared/src/config.ts`):

| Field | Meaning |
|---|---|
| `id` | Stable name, unique in the project, e.g. `app-1` |
| `url` | The app's URL as the agents reach it |
| `reset_url` | Puts the instance back to its seed: `POST`, then `GET` on 405 |
| `reset_command` | Or a shell command the agent runs. Used when `reset_url` is null |
| `serves` | `all`, `discovery` (discovery and mission jobs) or `verification` (repro jobs) |

| `target.app_mode` | Instances control hands out |
|---|---|
| `at_url` (default), `next_to_rover` | `target.instances`; when empty, one implicit instance `default` from `ready.url` with the project's `reset_url` / `reset_command` |
| `inside_agent` | None. Every agent has its own app on `localhost` |

Config validation refuses duplicate ids, two instances with the same key (scheme, host and port, lower case), and a list where no instance serves discovery or no instance serves verification.

## Allocation

The allocator is `packages/control/src/runs/app-instances.ts`. Runs calls it from `assignQueued()` through the `InstanceAllocator` hooks, and nothing else in the queue ordering changes.

```mermaid
sequenceDiagram
  participant R as Runs (tick)
  participant A as AppInstances
  participant DB as jobs table
  participant G as agent
  R->>A: pick(job)
  A->>DB: held = active jobs with app_instance_json
  alt no app needed
    A-->>R: null (assign without instance)
  else every usable instance held
    A-->>R: false (job stays queued)
  else free instance
    A-->>R: {id, url}
    R->>DB: assign: agent_id + app_instance_json
    R->>G: job.assign with app {instance_id, url, reset}
  end
```

- **The job row is the lease.** A job holds its instance while its status is `assigned`, `starting`, `running`, `paused` or `stopping`. A job that completes, fails, is cancelled or goes back to the queue (rejected, re-queued) frees it with no separate release step. A re-queued job gets `app_instance: null`.
- **Held across projects.** Instances are keyed by URL key, so two projects pointing at one app still never run two jobs on it.
- **Preference.** Repro jobs prefer `verification` instances, others `discovery` ones; `all` serves both, ranked after the job's own kind.
- **Healthy first.** An instance a health check failed on is taken only when no other is free. A job whose instance fails a check starts again on a fresh one ([Health per app instance](hosts.md#health-per-app-instance)).
- **No app needed.** `inside_agent`, a target without a URL, and repro cause-analysis jobs (no browser) take no instance.
- **Lost agents.** Every tick, `sweep()` looks at active jobs whose agent is `offline` with a last heartbeat older than `LOST_AGENT_MS` (10 minutes), with or without an instance. Control sends a durable `job.stop` and fails the job with `agent lost: offline for more than 10 min`, plus `; app instance <ID> is freed for other jobs` when it held one. Shorter outages keep the job and its instance: the agent buffers and resumes. An agent that never sent a heartbeat counts from when its job started. At startup control marks every agent `offline` until it reconnects (after a crash the rows still said `busy`), so an agent that never comes back is lost the same way. Offline time counts from no earlier than control's start, so an outage of control itself doesn't make its agents lost: they get 10 minutes after the restart to reconnect.

## What the agent gets

`JobAssignment.app` (`AppAssignment` in `packages/shared/src/protocol.ts`):

| Field | Value |
|---|---|
| `instance_id` | The held instance's id, or null for the agent's own app |
| `url` | The instance URL; the agent opens it instead of its `ROVERQA_APP_URL` |
| `reset.url`, `reset.command` | The instance's reset. For `inside_agent`, the project's reset (run on the agent's `localhost`) |

For repro jobs, `app.reset` wins over `repro.reset`.

## Fresh start

`packages/agent/src/app-reset.ts`, called from the job start path (`job.ts`) before each discovery or mission session, never from `act()`:

1. Close the previous session's browser.
2. `freshStart(app)`: run the reset with a 2-minute timeout (`APP_RESET_TIMEOUT_MS`).
3. Open a new browser on the app and sign in.

| Reset | Result |
|---|---|
| Configured, answers 2xx / exits 0 | Session starts. `started_fresh: true`, `app_reset_at` and `app_instance_id` on the session, and `environment.fresh_app` (shown as "App start" in issues) |
| Configured, fails or times out | `AppResetError`: the job fails with `app reset failed (<WHAT>: <WHY>); the session did not start` |
| None configured | Session starts on the app as it is, `started_fresh: false` |

Repro jobs reset per attempt in the repro runner, not here.

## Check

`POST /api/v1/projects/{project_id}/app-instances/{instance_id}/check` (dashboard: **Test**) resets the instance from control, then loads its URL.

| Status | When |
|---|---|
| `ok` | The reset answered 2xx and the app answered below 400 |
| `warn` | Control can't reach the reset or the app (agents may still), the reset is a command (runs on the agent), or no reset is set |
| `fail` | The reset or the app answered with an error |

The check is refused with 409 while a job holds the instance: a reset would pull the app from under its agent.

`GET /api/v1/projects/{project_id}/app-instances` lists the instances, the job holding each, and how many queued jobs wait for a free one.
