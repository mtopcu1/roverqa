# Data model

The main records Rover stores and how they relate. For contributors and coding agents. The zod schemas in `packages/shared/src` are the source of truth; this page is the map. Terms: [glossary.md](glossary.md).

## Records

```mermaid
erDiagram
  PROJECT ||--o{ PERSONA : has
  PROJECT ||--o{ CREDENTIAL : has
  PROJECT ||--o{ RUN : has
  RUN ||--o{ JOB : "split into"
  JOB ||--o{ AGENT_SESSION : "run as"
  AGENT_SESSION ||--o{ STEP : records
  STEP ||--o{ SUB_STEP : contains
  STEP ||--o{ OBSERVATION : produces
  OBSERVATION }o--|| SCREEN : "member of"
  SCREEN ||--o{ TRANSITION : "edge from"
  PROJECT ||--o{ FINDING : has
  FINDING ||--o{ FINDING_EVENT : history
  HOST ||--o{ AGENT_SESSION : "starts agents for"
```

| Record | Schema | File | Raw or derived |
|---|---|---|---|
| Project (target app, pinning, GitHub, known limits) | `ProjectConfig` | `config.ts` | config |
| Persona, fleet entry, modes | `Persona`, `FleetEntry`, `Mode` | `config.ts` | config |
| Test credential (`{{cred:name}}`) | `CredentialMeta` | `config.ts` | config (value encrypted) |
| Vision endpoint | `VisionEndpoint` | `config.ts` | config |
| Run, job, agent session | `Run`, `Job`, `AgentSession` | `model/runs.ts` | raw |
| Step, sub-step | `Step`, `SubStep` | `model/runs.ts` | raw |
| Screen observation | `ScreenObservation` | `model/map.ts` | raw |
| Screen, transition, flow | `Screen`, `Transition`, `Flow` | `model/map.ts` | derived (recomputable) |
| Map correction, uncertain pair | `MapCorrection`, `UncertainPair` | `model/map.ts` | raw / derived |
| Finding, finding event, repro attempt | `Finding`, `FindingEvent`, `ReproAttempt` | `model/findings.ts` | raw |
| Host | `Host` | `model/hosts.ts` | raw |
| Secret (metadata only) | `SecretMeta` | `model/settings.ts` | raw (value encrypted) |
| Usage record, account-limit sample, claim | `UsageRecord`, `AccountLimitSample`, `Claim` | `model/usage.ts` | raw |
| Job rejection, executor loss (control only, no API schema) | tables `job_rejections`, `job_executor_losses` | `control/migrations/0024_job_rejections.sql`, `0028_job_executor_losses.sql` | raw |
| Run metrics | `RunMetrics` | `model/runs.ts` | derived (written every 3 min) |

Raw records are append-only; derived ones are rebuilt by a map recompute ([architecture.md](architecture.md#memory-layers)). SQLite schema: `packages/control/migrations/`. Each table's row type is generated from it into `packages/control/src/store/row-types.gen.ts`. After adding a migration, run `pnpm --filter @roverqa/control gen:rows`; a control test fails until the file matches the schema. Number a new migration after the highest one on `main`: control refuses to start if a pending migration sorts before one the database already applied, unless its first lines include `-- order-independent: <why>` (only for a migration that touches no table a later one changes).

> [!NOTE]
> The `usage_records` table also holds control's own paid health-check calls (purpose `health_check`, `project_id` null; migration `0032_usage_health_calls.sql`). They are not `UsageRecord`s: `GET /projects/{project_id}/usage/records` leaves them out. `GET /usage/summary` adds their tokens and cost to its buckets and counts them as `health_calls` (not when it is filtered by `project_id`).

## Statuses

| Record | Statuses |
|---|---|
| Run (`RunStatus`) | `queued`, `running`, `paused`, `stopping`, `completed`, `failed`, `cancelled` |
| Run end (`Run.end_reason`) | `done`, `timeout`, `manual_stop`, `usage_cap`, `error`, `infra_error` ([infra-errors.md](infra-errors.md)) |
| Job (`JobStatus`) | `queued`, `assigned`, `starting`, `running`, `paused`, `stopping`, `completed`, `failed`, `cancelled`, `blocked` (a model service refused: [infra-errors.md](infra-errors.md)) |
| Job kind (`JobKind`) | `mission`, `discovery`, `repro` |
| Agent session end (`AgentSession.end_reason`) | `context_cutoff`, `job_end`, `stopped`, `crashed`, `disconnected` |
| Finding (`FindingStatus`) | See the state machine in [findings.md](findings.md#state-machine) (`FINDING_TRANSITIONS`) |
| Host (`HostStatus`) | `pending`, `online`, `degraded`, `offline`, `revoked` ([hosts.md](hosts.md#host-status)) |
| Pick (`PickKind`) | `shortlist`, `random`, `override`, `free` ([steering.md](steering.md#picks)) |
| Step tool (`StepTool`) | `look`, `act`, `route_to`, `scroll`, `verify` |
| Severity | `S1` (worst) to `S4` |

## Ids

Every id is a short prefix plus a random part, e.g. `prj_` project, `per_` persona, `run_` run, `job_` job, `obs_` observation, `fnd_` finding, `hst_` host, `vep_` vision endpoint. Fixtures in `packages/shared/fixtures/taskboard/` show complete examples of every record.

Screen, transition and flow ids are content hashes instead, so a map rebuild can retire them. A retired screen id still resolves to today's screen: see [map.md](map.md#screen-id-mapping).
