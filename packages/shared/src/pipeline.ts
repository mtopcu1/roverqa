// The visible pipeline (docs/findings.md#the-queue): what control is working on right now, grouped by finding.
//
//   GET /projects/{project_id}/pipeline               → Pipeline (running first, then queued in queue order)
//   POST /projects/{project_id}/findings/{id}/priority → move a finding in the queue (all its jobs follow)
//   live feed `pipeline.updated`                       → the same Pipeline, whenever it changes
//
// A finding's stage is one PipelineStage; `stageText` and `statusLine` turn it into the text the Queue view, the
// finding list, the finding page and the Live feed header all show, so they always say the same thing.
import { z } from 'zod';
import { id, named, Timestamp } from './common.js';
import { FindingStatus, ReproAttempt, ReproStage, Severity } from './model/findings.js';
import { JobKind } from './model/runs.js';

/** Layer number shown to people: 1 direct, 2 recorded cause, 3 inferred cause. The full path has none. */
export const LAYER_NUMBER = { direct: 1, recorded: 2, inferred: 3 } as const;

/**
 * What the agent is doing inside a repro job (`repro.progress`): resetting the app, signing in after a reset
 * (`setup`), replaying recorded actions, AI-located steps, a brain-guided attempt, or the symptom check.
 */
export const REPRO_PHASES = ['reset', 'setup', 'replay', 'ai_steps', 'brain', 'check'] as const;
export const ReproPhase = named('ReproPhase', z.enum(REPRO_PHASES));
export type ReproPhase = z.infer<typeof ReproPhase>;

/** Live progress of a repro job, sent by the agent (not durable: a lost one is simply replaced by the next). */
export const ReproProgress = named(
  'ReproProgress',
  z.object({
    job_id: id('job'),
    finding_id: id('finding'),
    /** 0-based attempt and the attempts of the job. */
    attempt: z.number().int().nonnegative(),
    attempts: z.number().int().positive(),
    phase: ReproPhase,
    /** 0-based index into the plan's path (or its setup steps in phase `setup`); null outside a step. */
    step: z.number().int().nonnegative().nullable(),
    /** Steps of the path (or of the setup) being driven. */
    steps: z.number().int().nonnegative(),
    /** The screen the current step should end on (ReproStep.expected_screen_name). */
    expected_screen: z.string().nullable(),
  }),
);
export type ReproProgress = z.infer<typeof ReproProgress>;

/**
 * Where a finding is in the pipeline.
 * - `triage`: control checks known limits and duplicates (no agent).
 * - `repro`: layer 1 (direct path, pure replay) or the full recorded path (`stage: full`, the safety net).
 * - `analysis`: layer 2 or 3: the brain picks causes / hypotheses (`action: ask_brain`), then each is replayed.
 * - `filing`: the GitHub issue is being written.
 */
export const PipelineStage = named(
  'PipelineStage',
  z.object({
    kind: z.enum(['triage', 'repro', 'analysis', 'filing']),
    /** The layer (or the full path) being tried; null for triage and filing. */
    stage: ReproStage.nullable(),
    /** analysis only: asking the brain for candidates, or replaying one of them. */
    action: z.enum(['ask_brain', 'replay']).nullable(),
    /** 1-based attempt of the current replay job, once one is running. */
    attempt: z.object({ index: z.number().int().positive(), of: z.number().int().positive() }).nullable(),
    /** analysis replays: which candidate (1-based) of the layer's candidates, and what it claims. */
    hypothesis: z.object({ index: z.number().int().positive(), of: z.number().int().positive(), summary: z.string() }).nullable(),
    /** The step the agent is replaying (1-based), from its live progress. */
    step: z
      .object({
        index: z.number().int().positive(),
        of: z.number().int().positive(),
        expected_screen: z.string().nullable(),
        phase: ReproPhase,
      })
      .nullable(),
  }),
);
export type PipelineStage = z.infer<typeof PipelineStage>;

/**
 * - `running`: an agent is on it (`agent_id`).
 * - `waiting`: handed to an agent that hasn't started yet (a container is starting), or queued at the front with no
 *   free agent.
 * - `queued`: in the queue at `position`.
 * - `control`: control itself is working on it (triage, choosing the next layer, filing): no agent needed.
 */
export const PipelineState = named('PipelineState', z.enum(['running', 'waiting', 'queued', 'control']));
export type PipelineState = z.infer<typeof PipelineState>;

/**
 * Why a queued job hasn't started (control's last queue pass, every 5 s). `no_agent`: no idle agent and no host could
 * start one; `rejected`: every idle agent rejected it; `app_instance`: every app instance is in use;
 * `vision_busy`: every vision endpoint the job may use is at its Max parallel;
 * `verification_reserve`: the free slots left are kept for verification; `usage_cap`: a usage cap stops new jobs;
 * `run_held`: the run's queue is held after a budget or auth refusal (Run.queue_hold).
 */
export const WaitReason = named(
  'WaitReason',
  z.object({
    code: z.enum(['no_agent', 'rejected', 'app_instance', 'vision_busy', 'verification_reserve', 'usage_cap', 'run_held']),
    detail: z.string(),
  }),
);
export type WaitReason = z.infer<typeof WaitReason>;

/** One attempt of the current job as it lands. */
export const PipelineAttempt = named(
  'PipelineAttempt',
  z.object({
    index: z.number().int().positive(),
    outcome: ReproAttempt.shape.outcome,
    reason: z.string().nullable(),
    ended_at: Timestamp.nullable(),
  }),
);
export type PipelineAttempt = z.infer<typeof PipelineAttempt>;

/** A control-side step (no agent): layer chosen, hypotheses generated, a verdict. Newest last. */
export const PipelineLogEntry = named('PipelineLogEntry', z.object({ at: Timestamp, text: z.string() }));
export type PipelineLogEntry = z.infer<typeof PipelineLogEntry>;

/** One finding that is running or queued. */
export const PipelineFinding = named(
  'PipelineFinding',
  z.object({
    finding_id: id('finding'),
    title: z.string(),
    severity: Severity,
    status: FindingStatus,
    /** The finding's priority (Finding.priority, 0 = default). */
    priority: z.number().int(),
    stage: PipelineStage,
    state: PipelineState,
    /** 1-based place in the project's queue (all queued jobs, in the order agents take them); null unless queued. */
    position: z.number().int().positive().nullable(),
    /** Why the queued job hasn't started; null or missing when it isn't queued or nothing holds it back. */
    wait_reason: WaitReason.nullable().optional(),
    job_id: id('job').nullable(),
    agent_id: id('agent').nullable(),
    queued_at: Timestamp.nullable(),
    started_at: Timestamp.nullable(),
    /** Attempts of the current job, as they land. */
    attempts: z.array(PipelineAttempt),
    /** Control-side steps of the current repro, newest last (at most 20). */
    log: z.array(PipelineLogEntry),
  }),
);
export type PipelineFinding = z.infer<typeof PipelineFinding>;

/** An explore or discovery job (and any other job that belongs to no finding): listed, not reorderable. */
export const PipelineJob = named(
  'PipelineJob',
  z.object({
    job_id: id('job'),
    kind: JobKind,
    run_id: id('run').nullable(),
    persona_id: id('persona'),
    state: PipelineState,
    position: z.number().int().positive().nullable(),
    /** Why the queued job hasn't started; null or missing when it isn't queued or nothing holds it back. */
    wait_reason: WaitReason.nullable().optional(),
    agent_id: id('agent').nullable(),
    created_at: Timestamp,
    started_at: Timestamp.nullable(),
  }),
);
export type PipelineJob = z.infer<typeof PipelineJob>;

export const Pipeline = named(
  'Pipeline',
  z.object({
    project_id: id('project'),
    generated_at: Timestamp,
    /** Running (and control-side) first, then waiting, then queued by position. */
    findings: z.array(PipelineFinding),
    jobs: z.array(PipelineJob),
  }),
);
export type Pipeline = z.infer<typeof Pipeline>;

/**
 * `POST /projects/{project_id}/findings/{finding_id}/priority`. `next`: ahead of everything queued; `up` / `down`: one
 * place among the queued findings; `default`: back to 0; an integer sets the priority itself.
 */
export const FindingPriorityRequest = named(
  'FindingPriorityRequest',
  z.object({ position: z.union([z.enum(['next', 'up', 'down', 'default']), z.number().int().min(-1000).max(1000)]) }),
);
export type FindingPriorityRequest = z.infer<typeof FindingPriorityRequest>;

// ------------------------------------------------------------------------------------------------ text

/** "layer 1", "layer 3", "full path". */
export function stageName(stage: PipelineStage['stage']): string | null {
  if (!stage) return null;
  return stage === 'full' ? 'full path' : `layer ${LAYER_NUMBER[stage]}`;
}

/** Where in a stage the finding is: layer, brain call, hypothesis and attempt, each when known. */
function stageParts(s: PipelineStage): string[] {
  const parts: string[] = [];
  const name = stageName(s.stage);
  if (name) parts.push(name);
  if (s.kind === 'analysis' && s.action === 'ask_brain') parts.push('asking the brain');
  if (s.hypothesis) parts.push(`hypothesis ${s.hypothesis.index}/${s.hypothesis.of}`);
  if (s.attempt) parts.push(`attempt ${s.attempt.index}/${s.attempt.of}`);
  return parts;
}

/** The stage as one short machine-ish line: "repro: layer 1 attempt 2/3", "analysis: layer 3 hypothesis 2/5". */
export function stageText(s: PipelineStage): string {
  if (s.kind === 'triage' || s.kind === 'filing') return s.kind;
  return `${s.kind}: ${stageParts(s).join(' ')}`;
}

/** Headline word per stage kind, for status lines. */
export const STAGE_HEADLINE: Record<PipelineStage['kind'], string> = {
  triage: 'Checking duplicates',
  repro: 'Repro',
  analysis: 'Analysing',
  filing: 'Filing',
};

/**
 * The status line every finding shows while it is in the pipeline: "Queued · position 4", "Analysing · layer 2",
 * "Repro · layer 1 · attempt 2/3 · running on agent-1". `agentName` maps an agent id to its display name.
 */
/** "Queued · position 2", plus what it waits for when control said (PipelineFinding.wait_reason). */
export function queuedLine(position: number | null, wait: WaitReason | null | undefined): string {
  return `Queued · position ${position ?? '?'}${wait ? ` · ${wait.detail}` : ''}`;
}

export function statusLine(
  f: Pick<PipelineFinding, 'stage' | 'state' | 'position' | 'agent_id' | 'wait_reason'>,
  agentName?: (id: string) => string,
): string {
  if (f.state === 'queued') return queuedLine(f.position, f.wait_reason);
  const s = f.stage;
  const parts = [STAGE_HEADLINE[s.kind], ...stageParts(s)];
  if (f.state === 'running' && f.agent_id) parts.push(`running on ${agentName?.(f.agent_id) ?? f.agent_id}`);
  if (f.state === 'waiting') parts.push('waiting for an agent');
  return parts.join(' · ');
}
