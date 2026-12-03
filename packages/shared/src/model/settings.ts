// Settings section (spec "Settings section"): the write-only secret store, system health checks and usage caps.
import { z } from 'zod';
import { id, named, SecretName, SecretRef, Timestamp } from '../common.js';
import { HealthCheckSource } from './app-health.js';

// ------------------------------------------------------------------ secrets

export const SecretKind = named('SecretKind', z.enum(['api_key', 'token', 'login', 'other']));
export type SecretKind = z.infer<typeof SecretKind>;

/** Where a secret is referenced from, e.g. `{ ref: 'secret:GITHUB_TOKEN', where: 'GitHub · project TaskBoard' }`. */
export const SecretUse = named(
  'SecretUse',
  z.object({
    ref: SecretRef,
    /** Config path that holds the ref, e.g. `settings.vision_endpoints[vep_x].api_key_ref`. */
    path: z.string(),
    /** Human label for the dashboard, e.g. `Vision · vLLM`. */
    label: z.string(),
  }),
);
export type SecretUse = z.infer<typeof SecretUse>;

export const SecretMeta = named(
  'SecretMeta',
  z.object({
    name: SecretName,
    kind: SecretKind,
    description: z.string(),
    /** Non-secret text shown with the secret (e.g. a test account's user name). Never the value. */
    label: z.string().nullable(),
    /** Masked hint: `••••9f2c` (last 4 characters) or `local` for values too short to show any part of. */
    hint: z.string(),
    /** Blur fields this value is typed into in stored screenshots. */
    mask_in_screenshots: z.boolean(),
    created_at: Timestamp,
    updated_at: Timestamp,
    /** Set by the user (or a health check that learns it, e.g. GitHub token expiry). */
    expires_at: Timestamp.nullable(),
    used_by: z.array(SecretUse),
  }),
  'A control secret, referenced from config as secret:NAME. Write-only: the API never returns the value.',
);
export type SecretMeta = z.infer<typeof SecretMeta>;

export const PutSecretRequest = named(
  'PutSecretRequest',
  z.object({
    value: z.string().min(1).max(16_384),
    kind: SecretKind.default('other'),
    description: z.string().max(500).default(''),
    label: z.string().max(200).nullable().default(null),
    expires_at: Timestamp.nullable().default(null),
    mask_in_screenshots: z.boolean().default(true),
  }),
);
export type PutSecretRequest = z.infer<typeof PutSecretRequest>;

// ------------------------------------------------------------------ health

export const HealthStatus = named('HealthStatus', z.enum(['ok', 'warn', 'fail', 'unknown']));
export type HealthStatus = z.infer<typeof HealthStatus>;

export const HealthCheckKind = named(
  'HealthCheckKind',
  z.enum(['control', 'vision', 'agents', 'hosts', 'brain', 'target', 'github', 'embedder', 'engine', 'queue']),
);
export type HealthCheckKind = z.infer<typeof HealthCheckKind>;

export const HealthCheck = named(
  'HealthCheck',
  z.object({
    /**
     * Stable id: `control`, `agents`, `brain`, `embedder`, `vision:<endpoint id>`, `target:<app key>` (one row per
     * app, appHealthKey; `target:<project id>` for a project whose ready check is a window title), `github:<project
     * id>`, `queue` (runs whose queue is held after a budget or auth refusal).
     */
    id: z.string().min(1),
    kind: HealthCheckKind,
    /** Row title, e.g. `Vision · vLLM`. */
    name: z.string(),
    status: HealthStatus,
    /** One line: what was found. */
    detail: z.string(),
    /** Short numbers for the right-hand side, e.g. `4.1 s locate · context 24000`. */
    metric: z.string().nullable(),
    /** Copy-pasteable fix when status is warn/fail. */
    fix: z.string().nullable(),
    checked_at: Timestamp,
    duration_ms: z.number().int().nonnegative(),
    /**
     * Who found this result when it isn't control's own check of the moment: a host or an agent (target app rows).
     * Missing or null: control checked it at `checked_at`.
     */
    source: HealthCheckSource.nullable().optional(),
    /** Target app rows: the projects that use this app, by name. Missing on other rows. */
    used_by: z.array(z.object({ project_id: id('project'), name: z.string() })).optional(),
    /**
     * Target app rows: the app instances that failed a check, each with the check, who said so and when. Missing or
     * empty: no instance of this app is known to be unhealthy.
     */
    unhealthy: z
      .array(
        z.object({
          project_id: id('project'),
          instance_id: z.string(),
          check: z.enum(['reachable', 'start_screen']),
          /** What was found, in the reporter's words; empty when it said nothing. */
          detail: z.string(),
          reporter: z.enum(['host', 'agent']),
          at: Timestamp,
        }),
      )
      .optional(),
  }),
);
export type HealthCheck = z.infer<typeof HealthCheck>;

export const HealthSummary = named(
  'HealthSummary',
  z.object({
    /** Worst status over all checks (`unknown` before the first run). */
    status: HealthStatus,
    ok: z.number().int().nonnegative(),
    warn: z.number().int().nonnegative(),
    fail: z.number().int().nonnegative(),
    /** Warn and fail rows, for the sidebar footer. */
    problems: z.array(z.object({ check_id: z.string(), name: z.string(), status: HealthStatus, detail: z.string() })),
    checked_at: Timestamp.nullable(),
  }),
  'Sidebar footer: worst status and the rows that need attention.',
);
export type HealthSummary = z.infer<typeof HealthSummary>;

export const HealthReport = named(
  'HealthReport',
  z.object({
    checks: z.array(HealthCheck),
    summary: HealthSummary,
    /** Automatic re-run interval. */
    interval_ms: z.number().int().positive(),
    /** A run is in progress right now. */
    running: z.boolean(),
  }),
);
export type HealthReport = z.infer<typeof HealthReport>;

const Counts = z.record(z.string(), z.number().int().nonnegative());

export const ControlMetrics = named(
  'ControlMetrics',
  z.object({
    at: Timestamp,
    /** Queued jobs, by why they haven't started (WaitReason code; `none` before the queue pass that saw them). */
    queue: z.object({ queued: z.number().int().nonnegative(), by_wait_reason: Counts }),
    /** Jobs not ended yet, by status; jobs that ended in the last hour and day, by final status. */
    jobs: z.object({ active: Counts, ended_last_hour: Counts, ended_last_day: Counts }),
    /** The latest health run: its summary and each check's status by check id (`unknown` before the first run). */
    health: z.object({ summary: HealthSummary, checks: z.record(z.string(), HealthStatus) }),
    storage: z.object({
      db_bytes: z.number().int().nonnegative(),
      blob_bytes: z.number().int().nonnegative(),
      /** null: no blob quota set. */
      blob_quota_bytes: z.number().int().nonnegative().nullable(),
    }),
    agents: z.object({ total: z.number().int().nonnegative(), by_status: Counts }),
    /** Enrolled hosts (not the built-in manual one). */
    hosts: z.object({ total: z.number().int().nonnegative(), by_status: Counts }),
  }),
  'One snapshot of control for monitoring: counts only, no names, URLs or secrets.',
);
export type ControlMetrics = z.infer<typeof ControlMetrics>;

// ------------------------------------------------------------------ usage caps

export const UsageCapName = named(
  'UsageCapName',
  z.enum([
    'run_max_agent_hours',
    'run_max_claude_pct',
    'run_max_vision_calls',
    'day_max_agent_hours',
    'day_max_claude_pct',
    'day_max_vision_calls',
    'pause_fleet_seven_day_pct',
    'no_new_job_five_hour_pct',
  ]),
);
export type UsageCapName = z.infer<typeof UsageCapName>;

/** One cap that was reached, with what control did about it. */
export const UsageCapTrip = named(
  'UsageCapTrip',
  z.object({
    id: z.string().min(1),
    cap: UsageCapName,
    scope: z.enum(['run', 'day', 'account']),
    run_id: id('run').nullable(),
    value: z.number(),
    limit: z.number(),
    /** stop_run: that run's queued jobs are cancelled and running jobs finish their step. pause_fleet: no new jobs and running jobs finish their step and stop. no_new_jobs: queued jobs wait. */
    action: z.enum(['stop_run', 'pause_fleet', 'no_new_jobs']),
    reason: z.string(),
    at: Timestamp,
    /** When the cap stopped applying (new day, window reset, cap raised). null while active. */
    cleared_at: Timestamp.nullable(),
  }),
);
export type UsageCapTrip = z.infer<typeof UsageCapTrip>;

const CapUsage = z.object({
  agent_hours: z.number().nonnegative(),
  vision_calls: z.number().int().nonnegative(),
  /** Points of the account's 7-day percent consumed, from limit samples (null without samples). */
  claude_pct: z.number().nonnegative().nullable(),
});

export const UsageCapState = named(
  'UsageCapState',
  z.object({
    /** ok: jobs flow. no_new_jobs: queued jobs wait. paused: no new jobs, running jobs were told to stop. */
    state: z.enum(['ok', 'no_new_jobs', 'paused']),
    active: z.array(UsageCapTrip),
    day: CapUsage.extend({ start: Timestamp }),
    account: z.object({
      five_hour_pct: z.number().nullable(),
      seven_day_pct: z.number().nullable(),
      sampled_at: Timestamp.nullable(),
    }),
    runs: z.array(CapUsage.extend({ run_id: id('run') })),
    evaluated_at: Timestamp,
  }),
);
export type UsageCapState = z.infer<typeof UsageCapState>;

export const VisionHealth = named(
  'VisionHealth',
  z.object({
    endpoint_id: id('visionEndpoint'),
    reachable: z.boolean(),
    busy: z.boolean(),
    latency_ms: z.number().int().nullable(),
    context_tokens: z.number().int().nullable(),
    thinking_detected: z.boolean().nullable(),
    active_agents: z.number().int().nonnegative(),
    checked_at: Timestamp,
    problems: z.array(z.string()),
  }),
);
export type VisionHealth = z.infer<typeof VisionHealth>;

/** Result of checking the brain on control: the claude CLI and the user's setup token (spec §5.1, §13 setup). */
export const BrainCheck = named(
  'BrainCheck',
  z.object({
    ok: z.boolean(),
    /** `claude` CLI found on control's PATH (or the configured path). */
    cli_found: z.boolean(),
    cli_version: z.string().nullable(),
    /** The oauth_token_ref resolves to a value. The value itself is never returned. */
    token_present: z.boolean(),
    /** A one-turn headless call succeeded with the configured model. */
    auth_ok: z.boolean().nullable(),
    model: z.string(),
    checked_at: Timestamp,
    problems: z.array(z.string()),
  }),
);
export type BrainCheck = z.infer<typeof BrainCheck>;
