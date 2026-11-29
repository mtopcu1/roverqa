// Repro cause analysis (docs/findings.md#shortest-repro-path): the brain's part. Control has no brain, so a layer-2 or
// layer-3 analysis runs as a repro job whose assignment carries a `ReproAnalysisRequest` instead of a repro plan. The
// agent asks its brain once (no tools) and answers with a `repro.analysis` message; control builds the candidate
// paths (map routes between the picked steps) and replays them as ordinary repro jobs.
//
// What a recorded step carries today (all of it goes to the brain): tool and instruction, the brain's thought,
// start/end time and timings (think time, wait before the action), the atomic actions (type, target description,
// position, exact typed text, key, scroll, drag target, each with its start time and duration), the screen before
// and after (id, name, description: area, kind, title, overlay, controls, counters, anomalies), the scroll position
// after, the act-outcome check and the result summary. Not recorded: reloads and history navigation outside act(),
// focus, the click interval inside a double click, the viewport after a resize, background work.
import { z } from 'zod';
import { id, named, Timestamp } from './common.js';
import {
  CandidateLayer,
  type Finding,
  FindingStatus,
  type FindingSummary,
  HypothesisStatus,
  ReproHypothesis,
  ReproLayer,
  SetupAction,
  Severity,
  SymptomKind,
} from './model/findings.js';
import { ScreenDescription, ScrollState } from './model/map.js';
import { StepTool } from './model/runs.js';

/** One atomic action of a recorded step, as the brain sees it. */
export const AnalysisAction = named(
  'AnalysisAction',
  z.object({
    type: z.string(),
    /** The element description (locate prompt), when known. */
    target: z.string().nullable(),
    /** Exact typed text (credentials stay `{{cred:name}}`). */
    text: z.string().nullable(),
    key: z.string().nullable(),
    scroll: z.object({ direction: z.enum(['up', 'down', 'left', 'right']), distance_px: z.number().int().nullable() }).nullable(),
    /** Milliseconds from the step's start to this action's start, and how long it took. */
    offset_ms: z.number().int().nonnegative(),
    duration_ms: z.number().int().nonnegative(),
  }),
);
export type AnalysisAction = z.infer<typeof AnalysisAction>;

/** One recorded step with everything Rover recorded about it. */
export const AnalysisStep = named(
  'AnalysisStep',
  z.object({
    /** 1-based position in the session. */
    n: z.number().int().positive(),
    step_id: id('step'),
    tool: StepTool,
    instruction: z.string().nullable(),
    /** The brain's thought before the step (why it did it). */
    thought: z.string().nullable(),
    /** Replayed when it is part of a path (act, route_to, scroll that did something). Only these can be causes. */
    replayable: z.boolean(),
    /** The step that showed the symptom. */
    trigger: z.boolean(),
    started_at: Timestamp,
    /** Time since the previous step ended (null for the first). */
    gap_ms: z.number().int().nonnegative().nullable(),
    duration_ms: z.number().int().nonnegative(),
    /** Wait before the action (raw-layer signal). */
    wait_before_ms: z.number().int().nonnegative(),
    actions: z.array(AnalysisAction),
    screen_before: z.object({ id: id('screen').nullable(), name: z.string().nullable() }),
    screen_after: z.object({ id: id('screen').nullable(), name: z.string().nullable() }),
    /** Description of the screen before / after the step (null when none was recorded). */
    before: ScreenDescription.nullable(),
    after: ScreenDescription.nullable(),
    scroll_after: ScrollState.nullable(),
    /** The act-outcome check: exit (navigated), local (changed in place), inert (nothing changed). */
    outcome: z.enum(['exit', 'local', 'inert']).nullable(),
    result: z.object({ status: z.enum(['ok', 'failed', 'partial']), summary: z.string().nullable() }),
  }),
);
export type AnalysisStep = z.infer<typeof AnalysisStep>;

/** A candidate or hypothesis already tried, for the layer-3 prompt ("layer 1 and 2 did not reproduce"). */
export const TriedCandidate = named(
  'TriedCandidate',
  z.object({
    layer: CandidateLayer,
    summary: z.string(),
    /** The path's instructions, in order. */
    steps: z.array(z.string()),
    status: HypothesisStatus,
    reproduced: z.number().int().nonnegative(),
    attempts: z.number().int().nonnegative(),
    note: z.string().nullable(),
  }),
);
export type TriedCandidate = z.infer<typeof TriedCandidate>;

/** What the brain gets for one analysis. */
export const ReproAnalysisRequest = named(
  'ReproAnalysisRequest',
  z.object({
    finding_id: id('finding'),
    /** recorded: pick the causal recorded steps; inferred: rank hypotheses with setup steps. */
    layer: z.enum(['recorded', 'inferred']),
    finding: z.object({
      title: z.string(),
      severity: Severity,
      expected: z.string(),
      actual: z.string(),
      symptom_check: z.string(),
      /** static or change; missing = static. */
      symptom_kind: SymptomKind.optional(),
      reported_steps: z.string(),
    }),
    /** Every recorded step of the reporting session up to and including the trigger. */
    steps: z.array(AnalysisStep).min(1),
    environment: z.object({
      viewport: z.object({ width: z.number().int(), height: z.number().int() }),
      locale: z.string(),
      timezone: z.string(),
      app_clock: Timestamp.nullable(),
    }),
    /** Layer 3: what layers 1 and 2 tried and how it went. */
    tried: z.array(TriedCandidate).default([]),
    /** Most candidates (recorded) or hypotheses (inferred) to return. */
    max: z.number().int().positive(),
  }),
);
export type ReproAnalysisRequest = z.infer<typeof ReproAnalysisRequest>;

/** One candidate the brain returns. Recorded: `causes` (recorded steps). Inferred: `setup`, optionally with causes. */
export const ReproCandidate = named(
  'ReproCandidate',
  z.object({
    summary: z.string().min(1),
    causes: z.array(z.object({ step_id: id('step'), reason: z.string() })).default([]),
    setup: z.array(z.object({ before_step_id: id('step').nullable(), action: SetupAction })).default([]),
  }),
);
export type ReproCandidate = z.infer<typeof ReproCandidate>;

/** The agent's answer (`repro.analysis` message): candidates best first, or an error. */
export const ReproAnalysisResult = named(
  'ReproAnalysisResult',
  z.object({
    finding_id: id('finding'),
    job_id: id('job'),
    layer: z.enum(['recorded', 'inferred']),
    candidates: z.array(ReproCandidate),
    error: z.string().nullable(),
  }),
);
export type ReproAnalysisResult = z.infer<typeof ReproAnalysisResult>;

/** One finding in the hypothesis-log export (`GET /projects/{project_id}/findings/repro-log`). */
export const ReproLogEntry = named(
  'ReproLogEntry',
  z.object({
    finding_id: id('finding'),
    title: z.string(),
    severity: Severity,
    status: FindingStatus,
    layer: ReproLayer.nullable(),
    verified: z.boolean(),
    flaky: z.boolean(),
    cause: z.string().nullable(),
    metrics: z.object({
      replays: z.number().int().nonnegative(),
      analyses: z.number().int().nonnegative(),
      steps_before: z.number().int().nonnegative(),
      steps_after: z.number().int().nonnegative(),
    }),
    hypotheses: z.array(ReproHypothesis),
  }),
);
export type ReproLogEntry = z.infer<typeof ReproLogEntry>;

/** A finding's hypothesis-log export entry; null when it has no repro cause analysis. */
export function reproLogEntry(f: Finding): ReproLogEntry | null {
  const a = f.repro_analysis;
  if (!a) return null;
  return {
    finding_id: f.id,
    title: f.title,
    severity: f.severity,
    status: f.status,
    layer: a.layer,
    verified: a.verified,
    flaky: a.flaky,
    cause: a.cause,
    metrics: a.metrics,
    hypotheses: a.hypotheses,
  };
}

/**
 * Where a finding stands in the repro cause analysis, for badges and filters: the winning layer when done,
 * `analysing` while queued or running, `not_analysed` for a confirmed or filed finding without an analysis (or whose
 * analysis gave up with an error), null for findings the analysis doesn't apply to (not confirmed yet, rejected, ...).
 */
export type ReproLayerState = ReproLayer | 'analysing' | 'not_analysed';
export const REPRO_STATE_UI: Record<'analysing' | 'not_analysed', { label: string }> = {
  analysing: { label: 'Finding the shortest path' },
  not_analysed: { label: 'Not analysed yet' },
};
export function reproLayerState(f: Pick<FindingSummary, 'status' | 'repro_analysis'>): ReproLayerState | null {
  const a = f.repro_analysis;
  if (a?.status === 'done' && a.layer) return a.layer;
  if (a && (a.status === 'queued' || a.status === 'running')) return 'analysing';
  return f.status === 'confirmed' || f.status === 'filed' ? 'not_analysed' : null;
}
