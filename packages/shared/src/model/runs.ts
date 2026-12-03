// Raw layer, part 1: agents, runs, jobs, agent sessions, steps and Midscene sub-steps.
// Steps are immutable once written; they are the source of truth the derived map is recomputed from.
import { z } from 'zod';
import { ImageRef, id, named, Point, Rect, Timestamp, TokenUsage, Viewport } from '../common.js';
import { FleetEntry, Mode } from '../config.js';
import { ActVerification, ReproLayer } from './findings.js';
import { InfraError, RunPreflight, RunQueueHold } from './infra.js';
import { JobOutcome } from './job-outcome.js';
import { type Known, known, unknown } from './known.js';

export const Agent = named(
  'Agent',
  z.object({
    id: id('agent'),
    name: z.string(),
    platform: z.enum(['linux-container', 'windows-native', 'linux-native']),
    version: z.string(),
    status: z.enum(['online', 'busy', 'paused', 'offline']),
    current_job_id: id('job').nullable(),
    last_heartbeat_at: Timestamp.nullable(),
    created_at: Timestamp,
    /**
     * A single-use agent (one job, in a container a host started) whose container is gone: it never comes back. Kept
     * for history, not counted among the fleet's agents. Missing or null: not finished.
     */
    finished_at: Timestamp.nullable().optional(),
  }),
);
export type Agent = z.infer<typeof Agent>;

export const RunStatus = named('RunStatus', z.enum(['queued', 'running', 'paused', 'stopping', 'completed', 'failed', 'cancelled']));
export type RunStatus = z.infer<typeof RunStatus>;

/** Summary written at run end (spec §8). */
export const RunReport = named(
  'RunReport',
  z.object({
    screens_discovered: z.number().int().nonnegative(),
    screens_visited: z.number().int().nonnegative(),
    flows_covered: z.number().int().nonnegative(),
    steps: z.number().int().nonnegative(),
    findings_reported: z.number().int().nonnegative(),
    brain_tokens: TokenUsage,
    vision_tokens: TokenUsage,
    mission_outcome: z.string().nullable(),
  }),
);
export type RunReport = z.infer<typeof RunReport>;

/** Assignment types (spec §21.2): the ranked target, the randomness share's draw, or none (free exploration). */
export const PickKind = named('PickKind', z.enum(['assigned', 'random', 'free']));
export type PickKind = z.infer<typeof PickKind>;

/**
 * Steering metrics of a run, computed live from the raw steps, picks and findings (spec §21.13, compared in R2).
 * Coverage = screens visited in this run / screens known in the map.
 */
export const RunSteeringMetrics = named(
  'RunSteeringMetrics',
  z.object({
    computed_at: Timestamp,
    steps: z.number().int().nonnegative(),
    coverage: z.object({
      screens_known: z.number().int().nonnegative(),
      screens_visited: z.number().int().nonnegative(),
      /** visited / known, 0 when nothing is known. */
      ratio: z.number().min(0).max(1),
    }),
    /** Share of the run's steps per area, largest first. */
    area_shares: z.array(z.object({ area: z.string(), steps: z.number().int().nonnegative(), share: z.number().min(0).max(1) })),
    largest_area_share: z.number().min(0).max(1),
    /** Picks and the findings reported while working on them, per pick type. */
    picks: z.array(
      z.object({
        kind: PickKind,
        picks: z.number().int().nonnegative(),
        findings: z.number().int().nonnegative(),
        findings_per_pick: z.number().nonnegative(),
      }),
    ),
    /** Assignments the diversity brake filtered (another area than the braked one was assigned). */
    brake_activations: z.number().int().nonnegative(),
    per_agent: z.array(
      z.object({
        job_id: id('job'),
        steps: z.number().int().nonnegative(),
        screens_visited: z.number().int().nonnegative(),
        largest_area: z.object({ area: z.string(), share: z.number().min(0).max(1) }).nullable(),
      }),
    ),
  }),
);
export type RunSteeringMetrics = z.infer<typeof RunSteeringMetrics>;

const count = z.number().int().nonnegative();
const ratio = z.number().min(0).max(1);
const ModelUsage = z.object({
  calls: count,
  input_tokens: count,
  output_tokens: count,
  cache_read_tokens: count,
  cache_write_tokens: count,
  /** Sum of the records' list-price cost; null when no record reported one (local models). */
  cost_usd: z.number().nonnegative().nullable(),
});

/**
 * Stored per-run metrics (spec §23): control writes a snapshot every few minutes while a run is active and a final
 * one at run end, into SQLite. The basis for comparing runs over time (R2). Computed from raw steps, picks, findings
 * and usage records, so a snapshot can always be recomputed.
 */
/** Per-run summary of the repro cause analysis. Averages are over analysed (done) findings; 0 when none. */
export const RunReproLayers = named(
  'RunReproLayers',
  z.object({
    /** Findings whose analysis is done. */
    analysed: count,
    /** Findings whose analysis is queued or running. */
    pending: count,
    /** Confirmed or filed findings without an analysis (older findings until the backfill runs, or errors). */
    not_analysed: count.default(0),
    direct: count,
    recorded: count,
    inferred: count,
    unexplained: count,
    /** Short paths that reproduced in some but not all attempts. */
    flaky: count,
    /** Repro attempts spent on the analysis, all findings. */
    replays: count,
    avg_steps_before: z.number().nonnegative(),
    avg_steps_after: z.number().nonnegative(),
    findings: z.array(
      z.object({
        finding_id: id('finding'),
        layer: ReproLayer.nullable(),
        replays: count,
        steps_before: count,
        steps_after: count,
      }),
    ),
  }),
);
export type RunReproLayers = z.infer<typeof RunReproLayers>;

export const RunMetrics = named(
  'RunMetrics',
  z.object({
    run_id: id('run'),
    project_id: id('project'),
    computed_at: Timestamp,
    /** The snapshot written at run end. Earlier snapshots are overwritten by later ones. */
    final: z.boolean(),
    /** Run start (or creation) to `computed_at` / run end. */
    duration_ms: count,
    steps: count,
    steps_per_hour: z.number().nonnegative(),
    /** Screens visited in this run / screens known in the map. */
    coverage: z.object({ screens_known: count, screens_visited: count, ratio }),
    /** Share of the run's steps per area, largest first. */
    area_shares: z.array(z.object({ area: z.string(), steps: count, share: ratio })),
    /** `act` steps by their outcome check: verified, failed (the intended effect did not happen), unknown. */
    acts: z.object({ total: count, verified: count, failed: count, unknown: count, success_ratio: ratio }),
    /**
     * Steering assignments by kind and what the agent did with them; `follow_rate` = executed / targets assigned
     * (assigned + random).
     */
    picks: z.object({ assigned: count, random: count, free: count, executed: count, skipped: count, follow_rate: ratio }),
    /** Findings reported in this run, by their current status. */
    findings: z.object({
      reported: count,
      suspects: count,
      rejected_at_gate: count,
      confirmed: count,
      filed: count,
      flaky: count,
      not_reproduced: count,
      duplicates: count,
      known_limits: count,
    }),
    vision_calls: count,
    brain: ModelUsage,
    vision: ModelUsage,
    /** Sum of the steps' agent counters (`Step.result.counters`), by name. Empty on runs from older agents. */
    agent_counters: z.record(z.string(), count).default({}),
    /**
     * Repro cause analysis of this run's confirmed findings (docs/findings.md#shortest-repro-path): the winning layer
     * per finding, replays used, path length before (full recording) and after (short path).
     */
    repro_layers: RunReproLayers.default({
      analysed: 0,
      pending: 0,
      not_analysed: 0,
      direct: 0,
      recorded: 0,
      inferred: 0,
      unexplained: 0,
      flaky: 0,
      replays: 0,
      avg_steps_before: 0,
      avg_steps_after: 0,
      findings: [],
    }),
    /**
     * The targets the checker assigned in this run, by what came of them, counted from the results the agents sent.
     * `skipped_by` has the skips per reason code (ASSIGNMENT_SKIP_REASONS). `follow_rate` = executed / (executed +
     * skipped), null while no assignment has a result. Missing on snapshots from older controls.
     */
    assignments: z
      .object({ open: count, executed: count, skipped: count, skipped_by: z.record(z.string(), count), follow_rate: ratio.nullable() })
      .optional(),
  }),
);
export type RunMetrics = z.infer<typeof RunMetrics>;

/** Who checks what a run sees: an engine behind the engine contract, or the checks built into control. */
export const RUN_CHECKERS = ['engine', 'builtin'] as const;
export const RunChecker = named('RunChecker', z.enum(RUN_CHECKERS));
export type RunChecker = z.infer<typeof RunChecker>;

/** A run = one fleet launch on one build. It owns one job per agent slot. */
export const Run = named(
  'Run',
  z.object({
    id: id('run'),
    project_id: id('project'),
    status: RunStatus,
    fleet: z.array(FleetEntry).min(1),
    /** Build identity (image tag or version passed by the user/CI). */
    build_id: z.string().nullable(),
    /** Free-text changelog the missions were split from, if any. */
    changelog: z.string().nullable(),
    /**
     * File this run's confirmed findings to GitHub: true / false for this run, null = the project's default
     * (`github.auto_file`). Missing on runs from older controls (= null).
     */
    file_issues: z.boolean().nullable().optional(),
    created_at: Timestamp,
    started_at: Timestamp.nullable(),
    ended_at: Timestamp.nullable(),
    /**
     * `infra_error`: no job got anything done because a model service refused (every job ended `blocked` or failed,
     * at least one blocked).
     */
    end_reason: z.enum(['done', 'timeout', 'manual_stop', 'usage_cap', 'error', 'infra_error']).nullable(),
    report: RunReport.nullable(),
    /**
     * The run's queue is held (docs/reference/infra-errors.md#circuit-breaker): no new job of the run starts until a
     * preflight passes or `POST /runs/{run_id}/resume`. null or missing: not held.
     */
    queue_hold: RunQueueHold.nullable().optional(),
    /** Live steering metrics; control fills it on `GET /runs/{run_id}`. Absent in lists. */
    steering: RunSteeringMetrics.optional(),
    /**
     * Who checks this run. Exactly one, set when the run starts and never changed. Missing only on runs from before
     * the field existed: read it with `runChecker`, which says unknown for those.
     */
    checker: RunChecker.optional(),
  }),
);
export type Run = z.infer<typeof Run>;

/** A run as control writes it from this version on: the checker is always there. */
export const CheckedRun = named('CheckedRun', Run.required({ checker: true }));
export type CheckedRun = z.infer<typeof CheckedRun>;

/** The checker of a run. Unknown for a run from before the field existed; nothing is assumed for it. */
export function runChecker(run: Pick<Run, 'checker'>): Known<RunChecker> {
  return run.checker === undefined ? unknown('not_tracked') : known(run.checker, 1, 'run');
}

export const JobKind = named('JobKind', z.enum(['mission', 'discovery', 'repro']));
export type JobKind = z.infer<typeof JobKind>;
/**
 * `blocked`: the job could not go on because a model service refused (budget, auth, rate limit, outage); its
 * `infra_error` says which and what the provider said. Terminal, like completed, failed and cancelled, and never read
 * as a finished exploration or a broken path.
 */
export const JobStatus = named(
  'JobStatus',
  z.enum(['queued', 'assigned', 'starting', 'running', 'paused', 'stopping', 'completed', 'failed', 'cancelled', 'blocked']),
);
export type JobStatus = z.infer<typeof JobStatus>;

/** The statuses a job never leaves. */
export const TERMINAL_JOB_STATUSES = ['completed', 'failed', 'cancelled', 'blocked'] as const satisfies readonly JobStatus[];
export type TerminalJobStatus = (typeof TERMINAL_JOB_STATUSES)[number];

const TERMINAL_JOB_STATUS_SET: ReadonlySet<JobStatus> = new Set<JobStatus>(TERMINAL_JOB_STATUSES);

/** Has the job ended? */
export function isTerminalJobStatus(s: JobStatus): s is TerminalJobStatus {
  return TERMINAL_JOB_STATUS_SET.has(s);
}

/** The app instance a job uses: the instance id from the project's target and its URL at assignment time. */
export const JobAppInstance = named('JobAppInstance', z.object({ id: z.string().min(1), url: z.url() }));
export type JobAppInstance = z.infer<typeof JobAppInstance>;

/** One agent's assignment. Repro jobs are created by control from a finding and may have no run. */
export const Job = named(
  'Job',
  z.object({
    id: id('job'),
    project_id: id('project'),
    run_id: id('run').nullable(),
    kind: JobKind,
    persona_id: id('persona'),
    mode: Mode.nullable(),
    finding_id: id('finding').nullable(),
    agent_id: id('agent').nullable(),
    status: JobStatus,
    /**
     * Queue priority: queued jobs are handed out highest first, then oldest first. Repro and analysis jobs inherit
     * their finding's priority (set per finding, never per job); every other job is 0. Missing = 0.
     */
    priority: z.number().int().optional(),
    created_at: Timestamp,
    started_at: Timestamp.nullable(),
    ended_at: Timestamp.nullable(),
    /** Agent's summary when it declared the mission done. */
    outcome_summary: z.string().nullable(),
    /**
     * The app instance control handed to this job (exclusive while the job is active; kept afterwards as a record).
     * null: none (queued, App inside the agent, or a job without a browser). Missing on jobs from older controls.
     */
    app_instance: JobAppInstance.nullable().optional(),
    /**
     * The last output of the job's agent container (redacted, at most 4 KB, cut at a line start), kept when the
     * container exited; null when it printed nothing or never ran in a container. Only on `GET /jobs/{job_id}`.
     */
    output_tail: z.string().nullable().optional(),
    /** A `blocked` job: the refusal that stopped it. null or missing otherwise. */
    infra_error: InfraError.nullable().optional(),
    /** How the job ended, beside `status`, `outcome_summary` and `infra_error`. Missing while it runs and on older jobs. */
    outcome: JobOutcome.optional(),
  }),
);
export type Job = z.infer<typeof Job>;

/** Start state and environment, recorded per session (spec §7.2 raw layer). */
export const SessionEnvironment = named(
  'SessionEnvironment',
  z.object({
    build_id: z.string().nullable(),
    data_seed: z.string().nullable(),
    /** The app was reset before the session's first step (same as AgentSession.started_fresh on newer agents). */
    fresh_app: z.boolean(),
    /** Frozen app clock if pinned, else null. */
    app_clock: Timestamp.nullable(),
    viewport: Viewport,
    locale: z.string(),
    timezone: z.string(),
    platform: z.string(),
    vision_model: z.string(),
    vision_family: z.string(),
    brain_model: z.string(),
    roverqa_version: z.string(),
  }),
);
export type SessionEnvironment = z.infer<typeof SessionEnvironment>;

/** One Claude session inside a job. A new one starts at the context cutoff, briefed from memory. */
export const AgentSession = named(
  'AgentSession',
  z.object({
    id: id('session'),
    job_id: id('job'),
    agent_id: id('agent'),
    /** 1-based index of the session within the job. */
    index: z.number().int().positive(),
    /** Claude Code session id (for --resume). */
    claude_session_id: z.string().nullable(),
    environment: SessionEnvironment,
    started_at: Timestamp,
    ended_at: Timestamp.nullable(),
    end_reason: z.enum(['context_cutoff', 'job_end', 'stopped', 'crashed', 'disconnected']).nullable(),
    /** Number of continuation re-prompts (headless sessions stop on their own). */
    continuations: z.number().int().nonnegative(),
    peak_context_tokens: z.number().int().nonnegative(),
    /**
     * The agent reset its app right before this session's first step (docs/app-modes.md#fresh-start). false: no reset
     * is configured, so the session started on whatever state the app was in. Missing on sessions of older agents.
     */
    started_fresh: z.boolean().optional(),
    /** When that reset finished. null when there was none. */
    app_reset_at: Timestamp.nullable().optional(),
    /** The app instance the session ran on (JobAppInstance.id). null: the agent's own app. */
    app_instance_id: z.string().nullable().optional(),
  }),
);
export type AgentSession = z.infer<typeof AgentSession>;

/** Atomic action kinds Midscene performs (its "Action Space"). Open-ended: new Midscene actions are accepted. */
export const KNOWN_ACTION_TYPES = [
  'Tap',
  'DoubleClick',
  'RightClick',
  'Hover',
  'Input',
  'ClearInput',
  'KeyboardPress',
  'Scroll',
  'DragAndDrop',
  'Sleep',
] as const;

/**
 * One atomic Midscene task inside an act(), in execution order (spike S0 §3):
 * `plan` (thought + planned actions, with the screenshot it reasoned on) → `locate` (prompt → pixel) → `action`.
 */
export const SubStep = named(
  'SubStep',
  z.object({
    index: z.number().int().nonnegative(),
    kind: z.enum(['plan', 'locate', 'action', 'error']),
    status: z.enum(['finished', 'failed', 'cancelled']),
    started_at: Timestamp,
    duration_ms: z.number().int().nonnegative(),
    /** plan: the model's thought. */
    thought: z.string().nullable().default(null),
    /** plan: final output when the plan ended the act ("done"). */
    output: z.string().nullable().default(null),
    /** plan: Midscene YAML flow entries for replay, stored as-is. */
    yaml_flow: z.array(z.record(z.string(), z.unknown())).nullable().default(null),
    /** plan: the screenshot the plan reasoned on. Screen identification runs on it when navigation happened. */
    screenshot: ImageRef.nullable().default(null),
    /** plan with screenshot: the observation created from it, if identification ran. */
    observation_id: id('observation').nullable().default(null),
    /** locate: the element description; action: the element acted on. */
    locate_prompt: z.string().nullable().default(null),
    center: Point.nullable().default(null),
    rect: Rect.nullable().default(null),
    /** action DragAndDrop: where the drag ended (`center`/`locate_prompt` are where it started). */
    to: Point.nullable().optional(),
    /** action DragAndDrop: the drop target's description. */
    to_locate_prompt: z.string().nullable().optional(),
    /** action: Midscene action type (see KNOWN_ACTION_TYPES). */
    action_type: z.string().nullable().default(null),
    /** action Input: exact text typed, with {{cred:name}} references, never credential values. */
    typed_text: z.string().nullable().default(null),
    /** action KeyboardPress: key name. */
    key_name: z.string().nullable().default(null),
    /** action Scroll. */
    scroll: z
      .object({ direction: z.enum(['up', 'down', 'left', 'right']), distance_px: z.number().int().nullable() })
      .nullable()
      .default(null),
    tokens: TokenUsage.nullable().default(null),
    error: z.string().nullable().default(null),
  }),
);
export type SubStep = z.infer<typeof SubStep>;

export const StepTool = named('StepTool', z.enum(['look', 'act', 'route_to', 'scroll', 'verify']));
export type StepTool = z.infer<typeof StepTool>;

export const StepTimings = named(
  'StepTimings',
  z.object({
    /** Brain think time: end of the previous tool call → start of this one. */
    brain_ms: z.number().int().nonnegative().nullable(),
    /** Wait before the action (raw-layer signal, spec §7.2). */
    wait_before_ms: z.number().int().nonnegative(),
    act_ms: z.number().int().nonnegative().nullable(),
    screenshot_ms: z.number().int().nonnegative(),
    /** null when the describe call was skipped (vision cost rules). */
    describe_ms: z.number().int().nonnegative().nullable(),
    identify_ms: z.number().int().nonnegative().nullable(),
    total_ms: z.number().int().nonnegative(),
  }),
);
export type StepTimings = z.infer<typeof StepTimings>;

/**
 * What the brain was told about its location at capture time. Historical (raw); the current assignment of an
 * observation to a screen lives in the derived layer (ScreenMember) and may differ after corrections.
 */
export const ScreenAtCapture = named(
  'ScreenAtCapture',
  z.object({
    screen_id: id('screen').nullable(),
    name: z.string().nullable(),
    is_new: z.boolean(),
    /**
     * `offline`: control was unreachable, identification deferred (control matches on upload). `control_error`:
     * control answered the identify call with an error; deferred the same way, but a bug to look at, not a blip.
     */
    method: z.enum(['identical_skip', 'route_prediction', 'exact_key', 'embedding', 'grey_zone', 'new', 'offline', 'control_error']),
    similarity: z.number().nullable(),
  }),
);
export type ScreenAtCapture = z.infer<typeof ScreenAtCapture>;

/** One brain tool call that touched the screen, with everything needed to replay and audit it. */
export const Step = named(
  'Step',
  z.object({
    id: id('step'),
    project_id: id('project'),
    run_id: id('run').nullable(),
    job_id: id('job'),
    session_id: id('session'),
    /** 1-based, gapless per session; also the ordering key in the live feed. */
    seq: z.number().int().positive(),
    tool: StepTool,
    /** The brain's instruction, with credential references only. */
    instruction: z.string().nullable(),
    /** Claude's visible reasoning before this call (shown in the live feed). */
    brain_thought: z.string().nullable(),
    started_at: Timestamp,
    ended_at: Timestamp,
    timings: StepTimings,
    substeps: z.array(SubStep),
    screenshot_before: ImageRef.nullable(),
    screenshot_after: ImageRef,
    /** Observations created by this step (after-screenshot plus navigating plan screenshots), in order. */
    observation_ids: z.array(id('observation')),
    screen_at_capture: ScreenAtCapture,
    result: z.object({
      /**
       * `infra_error`: a model service refused while the step ran (`infra_error` says which); the step says nothing
       * about the app, its element or its path.
       */
      status: z.enum(['ok', 'failed', 'partial', 'infra_error']),
      summary: z.string().nullable(),
      error: z.string().nullable(),
      /** Set with status `infra_error`. Missing on other steps. */
      infra_error: InfraError.nullable().optional(),
      /** act / route_to: the act-outcome check. Absent on older steps and on look / scroll. */
      verification: ActVerification.nullable().optional(),
      /**
       * Agent counters attributed to this step (e.g. `describe_reused`, `brain_resets`), summed per run into
       * `RunMetrics.agent_counters`. Names are open-ended so a new switch can report itself without a schema change.
       */
      counters: z.record(z.string(), z.number().int().nonnegative()).optional(),
    }),
    /** Aggregate Midscene (plan/locate) and describe tokens for this step. */
    vision_tokens: TokenUsage,
  }),
);
export type Step = z.infer<typeof Step>;

// Stopping, resuming and preflighting a run live here, next to Run, and are spread into API_ROUTES (api.ts imports
// this file, so the prefix is spelled out rather than imported).
const v1 = (p: string) => `/api/v1${p}`;
const runParams = z.object({ run_id: id('run') });

export const RUN_CONTROL_ROUTES = [
  {
    method: 'post',
    path: v1('/runs/{run_id}/stop'),
    operationId: 'stopRun',
    summary: 'Graceful stop of all jobs in the run',
    tag: 'runs',
    params: runParams,
    body: named('StopRunRequest', z.object({ reason: z.string().default('manual stop') })),
    response: Run,
  },
  {
    method: 'post',
    path: v1('/runs/{run_id}/resume'),
    operationId: 'resumeRun',
    summary: "Lift the run's queue hold (docs/reference/infra-errors.md#circuit-breaker) and start its blocked jobs again",
    tag: 'runs',
    params: runParams,
    response: Run,
  },
  {
    method: 'post',
    path: v1('/projects/{project_id}/runs/preflight'),
    operationId: 'preflightRun',
    summary: 'Check the balance of the vision endpoints a run would use (docs/reference/infra-errors.md#budget-preflight)',
    tag: 'runs',
    params: z.object({ project_id: id('project') }),
    response: RunPreflight,
  },
] as const;
