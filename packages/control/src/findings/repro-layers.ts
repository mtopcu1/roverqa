// Repro cause analysis (docs/findings.md#shortest-repro-path): after a finding is confirmed, find the shortest path
// that still reproduces it. The analysis classifies the bug, not the steps, and tries layers cheapest first:
//
//   1 direct      preamble + shortest map route to the trigger's screen + the trigger verbatim (no brain)
//   2 recorded    the brain picks the causal recorded steps; path = those steps, map routes between them, trigger
//   3 inferred    the brain gets everything layers 1 and 2 tried and returns hypotheses with setup steps
//   unexplained   nothing shorter reproduced: the full recorded path stands
//
// Only a passing replay counts (every attempt of a policy.repro_attempts round). A partial replay (some attempts)
// keeps that path and marks the analysis flaky without escalating; only 0 reproduced escalates. The analysis never
// delays confirmation or filing: it starts once the finding is confirmed (and filed, with auto-file) and its
// result updates the finding (and, through `onDone`, the issue).
//
// Every candidate is a hypothesis in the finding's log (ReproAnalysis.hypotheses), replayed as an ordinary repro
// job (purpose 'shorten'). Layers 2 and 3 need the brain, which runs on agents: they are repro jobs whose assignment
// carries a ReproAnalysisRequest, answered by a `repro.analysis` message. `repro_layer_jobs` maps those jobs back.
import type {
  AnalysisStep,
  Finding,
  FindingsPolicy,
  Job,
  JobAssignment,
  ReproAnalysis,
  ReproAnalysisRequest,
  ReproAnalysisResult,
  ReproCandidate,
  ReproHypothesis,
  ReproLayer,
  ReproStep,
  ScreenDescription,
  SetupAction,
  Step,
} from '@roverqa/shared';
import { reproLayerState } from '@roverqa/shared';
import type { z } from 'zod';
import type { Db } from '../db/migrate.js';
import type { EventBus } from '../events.js';
import type { Memory } from '../memory/memory.js';
import type { RawStore } from '../store/raw.js';
import { all, json, one, type Row } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { ControlError } from '../util/errors.js';
import { newId } from '../util/ids.js';
import type { Findings } from './findings.js';
import { isReplayable, type PhashOf, phashLookup, preambleSteps, previousScreen, sessionSteps, toReproStep } from './repro-plan.js';

type ReproPlan = NonNullable<JobAssignment['repro']>;
type ScrollState = z.infer<typeof import('@roverqa/shared').ScrollState>;
type Route = Pick<Memory, 'route'>;
type Hyp = ReproHypothesis;
type CandidateLayer = Hyp['layer'];
type Cause = Hyp['causes'][number];
type Setup = Hyp['setup'][number];

/** Statuses a finding can be analysed in (the analysis runs after confirmation). */
export const ANALYSABLE = new Set<Finding['status']>(['confirmed', 'filed']);

// ------------------------------------------------------------------------------------------------ pure path builders

/** Everything Rover did from session start up to the trigger: every replayable step, roles set, no window. */
export function fullRecordedPath(steps: Step[], phashOf: PhashOf | null): ReproStep[] {
  const replayable = steps.filter(isReplayable);
  const preamble = new Set(preambleSteps(steps).map((s) => s.id));
  return replayable.map((s, i) => {
    const trigger = i === replayable.length - 1;
    return { ...toReproStep(s, trigger, phashOf), role: trigger ? 'trigger' : preamble.has(s.id) ? 'preamble' : 'step' };
  });
}

/** Map hops from `from` (null = app start) to `to`, as route steps. Throws when no route is known. */
function routeSteps(memory: Route, from: string | null, to: string): ReproStep[] {
  if (from === to) return [];
  return memory.route({ from_screen_id: from, to_screen_id: to }).path.map((hop) => ({
    instruction: hop.action,
    transition_id: hop.transition_id,
    expected_screen_id: hop.to_screen_id,
    trigger: false,
    source_step_id: null,
    actions: [],
    expected_after: null,
    role: 'route' as const,
  }));
}

/** A layer-3 setup action as a path step (the agent performs it, AI-driven). */
export function setupStep(action: SetupAction, reason: string | null): ReproStep {
  return {
    instruction: action.instruction,
    transition_id: null,
    expected_screen_id: null,
    trigger: false,
    source_step_id: null,
    actions: [],
    expected_after: null,
    setup: action,
    role: 'setup',
    relevance: 'likely',
    reason,
  };
}

export type PathResult = { path: ReproStep[]; note: string | null } | { path: null; note: string };

/**
 * A candidate path: the recorded preamble (sign-in with its inputs), then for each cause (in recorded order) the map
 * route to the screen it was done on and the cause verbatim, setup actions in front of the step they precede (null:
 * right before the trigger), then the route to the trigger's screen and the trigger verbatim. Layer 1 is the case
 * with no causes and no setup.
 */
export function buildCandidatePath(p: {
  steps: Step[];
  causes?: Cause[];
  setup?: Setup[];
  memory: Route;
  phashOf: PhashOf | null;
  /** Reason shown on setup steps (the hypothesis summary). */
  setupReason?: string | null;
}): PathResult {
  const replayable = p.steps.filter(isReplayable);
  const trigger = replayable.at(-1);
  if (!trigger) return { path: null, note: 'nothing replayable was recorded' };
  const byId = new Map(replayable.map((s) => [s.id, s]));
  const notes: string[] = [];
  const reasons = new Map<string, string>();
  for (const c of p.causes ?? []) {
    if (c.step_id === trigger.id) continue;
    if (!byId.has(c.step_id)) {
      notes.push(`ignored cause ${c.step_id}: not a replayable recorded step`);
      continue;
    }
    reasons.set(c.step_id, c.reason);
  }
  const preamble = preambleSteps(p.steps);
  const inPreamble = new Set(preamble.map((s) => s.id));
  const triggerInPreamble = inPreamble.has(trigger.id);
  const setupBefore = new Map<string, SetupAction[]>();
  const setupAtTrigger: SetupAction[] = [];
  for (const s of p.setup ?? []) {
    if (s.before_step_id && s.before_step_id !== trigger.id && reasons.has(s.before_step_id))
      setupBefore.set(s.before_step_id, [...(setupBefore.get(s.before_step_id) ?? []), s.action]);
    else setupAtTrigger.push(s.action);
  }
  const reason = p.setupReason ?? null;
  const out: ReproStep[] = [];
  let at: string | null = null;
  const push = (s: Step, role: 'preamble' | 'cause' | 'trigger') => {
    for (const a of setupBefore.get(s.id) ?? []) out.push(setupStep(a, reason));
    if (role === 'trigger') for (const a of setupAtTrigger) out.push(setupStep(a, reason));
    const step = toReproStep(s, role === 'trigger', p.phashOf);
    const why = reasons.get(s.id);
    out.push({
      ...step,
      role: why ? 'cause' : role,
      ...(why ? { relevance: 'likely' as const, reason: why } : {}),
      ...(role === 'trigger' ? { relevance: 'likely' as const } : {}),
    });
    at = s.screen_at_capture.screen_id ?? at;
  };
  // The preamble up to the trigger when the bug is on the start screen, else the whole preamble.
  for (const s of preamble) {
    if (s.id === trigger.id) break;
    push(s, 'preamble');
  }
  const goTo = (s: Step): string | null => {
    const screen = previousScreen(p.steps, s);
    if (!screen) return null;
    try {
      out.push(...routeSteps(p.memory, at, screen));
      at = screen;
      return null;
    } catch {
      return `no known route to the screen before "${s.instruction ?? s.tool}"`;
    }
  };
  for (const s of replayable) {
    if (s.id === trigger.id || !reasons.has(s.id) || inPreamble.has(s.id)) continue;
    const err = goTo(s);
    if (err) return { path: null, note: err };
    push(s, 'cause');
  }
  if (!triggerInPreamble) {
    const err = goTo(trigger);
    if (err) return { path: null, note: err };
  }
  push(trigger, 'trigger');
  return { path: out, note: notes.length ? notes.join('; ') : null };
}

/** Identity of a path for "already tried" checks: recorded steps, map hops and setup actions in order. */
export function pathSignature(path: readonly ReproStep[]): string {
  return path
    .map((s) =>
      s.setup
        ? `setup:${s.setup.kind}:${s.setup.wait_ms ?? ''}:${s.setup.instruction}`
        : s.source_step_id
          ? `step:${s.source_step_id}`
          : s.transition_id
            ? `route:${s.transition_id}`
            : `ai:${s.instruction}`,
    )
    .join('|');
}

/** Mark the relevant steps of the full path from the winning (or best) hypothesis. */
export function markFullPath(full: readonly ReproStep[], hyp: Hyp | null, relevance: 'verified' | 'likely'): ReproStep[] {
  const reasons = new Map((hyp?.causes ?? []).map((c) => [c.step_id, c.reason]));
  return full.map((s) => {
    const why = s.source_step_id ? reasons.get(s.source_step_id) : undefined;
    if (s.trigger) return { ...s, relevance: hyp ? relevance : null };
    if (why) return { ...s, relevance, reason: why };
    return { ...s, relevance: null, reason: null };
  });
}

/** One line naming the cause: the hypothesis summary for recorded, "needed: …" for inferred, null for direct. */
export function causeLine(hyp: Hyp): string | null {
  if (hyp.layer === 'direct') return null;
  const s = hyp.summary.trim().replace(/\.$/, '');
  if (hyp.layer === 'recorded') return s;
  return /^needed:/i.test(s) ? s : `needed: ${s.charAt(0).toLowerCase()}${s.slice(1)}`;
}

/** Verdict of one replay round: verified (every attempt of a full round), partial, or nothing. */
export function replayVerdict(
  outcomes: (ReproAttemptOutcome | null)[],
  need: number,
): { status: Hyp['status']; attempts: number; reproduced: number } {
  // Errors (crash, stop) say nothing about the bug; only finished attempts count.
  const done = outcomes.filter((o): o is Exclude<ReproAttemptOutcome, 'error'> => o !== null && o !== 'error');
  const reproduced = done.filter((o) => o === 'reproduced').length;
  if (done.length === 0) return { status: 'error', attempts: 0, reproduced: 0 };
  if (reproduced === done.length && done.length >= need) return { status: 'reproduced', attempts: done.length, reproduced };
  if (reproduced > 0) return { status: 'partial', attempts: done.length, reproduced };
  const broken = done.every((o) => o === 'path_failed');
  return { status: broken ? 'path_failed' : 'not_reproduced', attempts: done.length, reproduced };
}
type ReproAttemptOutcome = 'reproduced' | 'not_reproduced' | 'path_failed' | 'error';

// ------------------------------------------------------------------------------------------------ analysis request

/** Every recorded step with what Rover recorded about it, for the brain (see shared/repro-analysis.ts). */
export function analysisSteps(db: Db, steps: Step[], triggerId: string): AnalysisStep[] {
  const desc = (obsId: string | undefined): { d: ScreenDescription | null; scroll: ScrollState | null } => {
    if (!obsId) return { d: null, scroll: null };
    const r = one<Row>(db, 'SELECT description_json, scroll_json FROM observations WHERE id = ?', obsId);
    return r ? { d: JSON.parse(r.description_json), scroll: r.scroll_json ? JSON.parse(r.scroll_json) : null } : { d: null, scroll: null };
  };
  const ms = (a: string, b: string) => Math.max(0, Date.parse(b) - Date.parse(a));
  let prevAfter: ScreenDescription | null = null;
  return steps.map((s, i) => {
    const prev = steps[i - 1];
    const after = desc(s.observation_ids.at(-1));
    const out: AnalysisStep = {
      n: i + 1,
      step_id: s.id,
      tool: s.tool,
      instruction: s.instruction,
      thought: s.brain_thought,
      replayable: isReplayable(s),
      trigger: s.id === triggerId,
      started_at: s.started_at,
      gap_ms: prev ? ms(prev.ended_at, s.started_at) : null,
      duration_ms: ms(s.started_at, s.ended_at),
      wait_before_ms: s.timings.wait_before_ms,
      actions: s.substeps
        .filter((x) => x.kind === 'action' && x.status === 'finished' && x.action_type)
        .map((x) => ({
          type: x.action_type!,
          target: x.locate_prompt,
          text: x.typed_text,
          key: x.key_name,
          scroll: x.scroll,
          offset_ms: ms(s.started_at, x.started_at),
          duration_ms: x.duration_ms,
        })),
      screen_before: { id: prev?.screen_at_capture.screen_id ?? null, name: prev?.screen_at_capture.name ?? null },
      screen_after: { id: s.screen_at_capture.screen_id, name: s.screen_at_capture.name },
      before: prevAfter,
      after: after.d,
      scroll_after: after.scroll,
      outcome: s.result.verification?.outcome ?? null,
      result: { status: s.result.status, summary: s.result.summary },
    };
    prevAfter = after.d ?? prevAfter;
    return out;
  });
}

/**
 * The findings a backfill starts, oldest first: confirmed or filed findings that were never analysed (an upgrade
 * from before the analysis, or one that ended in an error). Findings with a finished or running analysis are skipped.
 */
export function backfillSelection<F extends Pick<Finding, 'id' | 'status' | 'repro_analysis' | 'reported_at'>>(
  findings: readonly F[],
): { start: F[]; skipped: number } {
  const analysable = findings.filter((f) => ANALYSABLE.has(f.status));
  const start = analysable
    .filter((f) => reproLayerState(f) === 'not_analysed')
    .sort((a, b) => a.reported_at.localeCompare(b.reported_at) || a.id.localeCompare(b.id));
  return { start, skipped: analysable.length - start.length };
}

/** What layers 1 and 2 tried, for the layer-3 prompt. */
export function triedCandidates(hyps: readonly Hyp[]): ReproAnalysisRequest['tried'] {
  return hyps.map((h) => ({
    layer: h.layer,
    summary: h.summary,
    steps: h.path.map((s) => s.instruction),
    status: h.status,
    reproduced: h.reproduced,
    attempts: h.attempts,
    note: h.note,
  }));
}

// ------------------------------------------------------------------------------------------------ orchestrator

export interface ReproLayersDeps {
  db: Db;
  clock: Clock;
  bus: EventBus;
  store: RawStore;
  findings: Findings;
  memory: Route;
  policy: () => FindingsPolicy;
  /** Hand queued jobs to agents (Runs.tick). */
  tick: () => void;
  log?: (level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;
  /** Called once an analysis is done (the issue update hook). Errors are logged, never thrown. */
  onDone?: (f: Finding) => Promise<void>;
}

interface LayerJobRow {
  job_id: string;
  finding_id: string;
  kind: 'replay' | 'analysis';
  layer: CandidateLayer;
  hypothesis_id: string | null;
  request_json: string | null;
  done: number;
}

const TERMINAL_JOB = new Set<Job['status']>(['completed', 'failed', 'cancelled']);
const NEXT: Record<ReproAnalysis['stage'] & string, 'recorded' | 'inferred' | null> = {
  direct: 'recorded',
  recorded: 'inferred',
  inferred: null,
  full: null,
};

export class ReproLayers {
  constructor(private readonly d: ReproLayersDeps) {}

  private get f() {
    return this.d.findings;
  }
  private now() {
    return this.d.clock.now().toISOString();
  }
  private log(level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) {
    this.d.log?.(level, msg, extra);
  }

  /** The layer job behind a repro job, if it is one. */
  layerJob(jobId: string): LayerJobRow | null {
    return one<LayerJobRow>(this.d.db, 'SELECT * FROM repro_layer_jobs WHERE job_id = ?', jobId) ?? null;
  }

  /**
   * Start (or restart) the analysis of a confirmed or filed finding. `force` (the dashboard action) re-runs a done
   * analysis; otherwise a finding that already has one is left alone.
   */
  start(findingId: string, force = false): Finding {
    let f = this.f.get(findingId);
    const policy = this.d.policy().repro_layers;
    if (!policy.enabled) {
      if (force) throw new ControlError('conflict', 'the repro cause analysis is turned off (findings.repro_layers.enabled)');
      return f;
    }
    if (!ANALYSABLE.has(f.status)) {
      if (force) throw new ControlError('conflict', `finding ${f.id} is ${f.status}; only confirmed or filed findings are analysed`);
      return f;
    }
    if (f.repro_analysis && !force) return f;
    this.cancelOpenJobs(f.id);
    const steps = sessionSteps(this.d.db, f.reported_session_id, f.reported_step_id);
    const phashOf = phashLookup(this.d.db);
    let full = fullRecordedPath(steps, phashOf);
    if (full.length === 0) full = f.repro_path.map((s) => ({ ...s, role: s.trigger ? ('trigger' as const) : ('step' as const) }));
    const now = this.now();
    const analysis: ReproAnalysis = {
      status: 'running',
      stage: 'direct',
      layer: null,
      verified: false,
      flaky: false,
      cause: null,
      short_path: [],
      full_path: full,
      hypotheses: [],
      metrics: { replays: 0, analyses: 0, steps_before: full.length, steps_after: 0 },
      note: null,
      started_at: now,
      ended_at: null,
    };
    if (steps.filter(isReplayable).length === 0) {
      f = this.save(f.id, analysis);
      return this.finishUnexplained(f, 'nothing replayable was recorded: the reported path stands');
    }
    // Layer 1: direct. No brain: the shortest route to the trigger's screen, then the trigger.
    const built = buildCandidatePath({ steps, memory: this.d.memory, phashOf });
    const hyp = this.hypothesis('direct', 1, 'The trigger alone, reached by the shortest known route', [], [], built);
    analysis.hypotheses.push(hyp);
    f = this.save(f.id, analysis);
    this.log('info', 'repro cause analysis started', { finding_id: f.id, steps: full.length });
    return this.next(f);
  }

  private hypothesis(layer: CandidateLayer, rank: number, summary: string, causes: Cause[], setup: Setup[], built: PathResult): Hyp {
    return {
      id: newId('hypothesis', this.d.clock.now().getTime()),
      layer,
      rank,
      summary,
      causes,
      setup,
      path: built.path ?? [],
      status: built.path ? 'pending' : 'skipped',
      job_id: null,
      attempts: 0,
      reproduced: 0,
      note: built.note,
      created_at: this.now(),
      ended_at: built.path ? null : this.now(),
    };
  }

  /** Replay the next pending hypothesis of the current stage, or escalate when the stage has none left. */
  private next(f: Finding): Finding {
    const a = f.repro_analysis!;
    const stage = a.stage!;
    const tried = new Map<string, Hyp>();
    for (const h of a.hypotheses)
      if (h.status !== 'pending' && h.status !== 'skipped' && h.path.length) tried.set(pathSignature(h.path), h);
    for (const h of a.hypotheses) {
      if (h.layer !== stage || h.status !== 'pending') continue;
      const same = tried.get(pathSignature(h.path));
      if (same) {
        // Already replayed this exact path (e.g. a layer-2 pick that equals the direct path): reuse nothing, skip.
        h.status = 'skipped';
        h.note = `same path as ${same.id} (${same.layer}, ${same.status})`;
        h.ended_at = this.now();
        continue;
      }
      return this.replay(f, h);
    }
    return this.escalate(f);
  }

  private escalate(f: Finding): Finding {
    const a = f.repro_analysis!;
    const policy = this.d.policy().repro_layers;
    let to = NEXT[a.stage!];
    if (to === 'inferred' && !policy.inferred) to = null;
    if (!to) return this.finishUnexplained(this.save(f.id, a), 'nothing shorter reproduced: the full recorded path stands');
    a.stage = to;
    return this.askBrain(this.save(f.id, a), to);
  }

  /** Queue a repro job; `kind` replay replays a hypothesis, analysis asks the brain for candidates. */
  private queueJob(
    f: Finding,
    kind: 'replay' | 'analysis',
    layer: CandidateLayer,
    hypothesisId: string | null,
    request: ReproAnalysisRequest | null,
  ): Job {
    const reporting = this.d.store.job(this.d.store.session(f.reported_session_id).job_id);
    const personas = this.d.store.project(f.project_id).personas;
    const personaId = personas.some((p) => p.id === reporting.persona_id)
      ? reporting.persona_id
      : (personas[0]?.id ?? reporting.persona_id);
    const now = this.d.clock.now();
    const job: Job = {
      id: newId('job', now.getTime()),
      project_id: f.project_id,
      run_id: null,
      kind: 'repro',
      persona_id: personaId,
      mode: null,
      finding_id: f.id,
      agent_id: null,
      status: 'queued',
      created_at: now.toISOString(),
      started_at: null,
      ended_at: null,
      outcome_summary: null,
    };
    this.d.db
      .prepare(
        `INSERT INTO repro_layer_jobs (job_id, finding_id, kind, layer, hypothesis_id, request_json, done, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(job.id, f.id, kind, layer, hypothesisId, request ? json(request) : null, job.created_at);
    this.d.store.putJob(job);
    this.d.bus.publish(job.project_id, { type: 'job.updated', job });
    this.d.tick();
    return job;
  }

  private replay(f: Finding, h: Hyp): Finding {
    const a = f.repro_analysis!;
    const job = this.queueJob(f, 'replay', h.layer, h.id, null);
    h.status = 'running';
    h.job_id = job.id;
    this.log('info', 'repro layer replay queued', { finding_id: f.id, layer: h.layer, hypothesis_id: h.id, steps: h.path.length });
    return this.save(f.id, a);
  }

  private askBrain(f: Finding, layer: 'recorded' | 'inferred'): Finding {
    const a = f.repro_analysis!;
    const policy = this.d.policy().repro_layers;
    const steps = sessionSteps(this.d.db, f.reported_session_id, f.reported_step_id);
    const reporting = this.d.store.job(this.d.store.session(f.reported_session_id).job_id);
    const project = this.d.store.project(f.project_id);
    const persona = project.personas.find((p) => p.id === reporting.persona_id) ?? project.personas[0];
    const trigger = steps.filter(isReplayable).at(-1);
    const request: ReproAnalysisRequest = {
      finding_id: f.id,
      layer,
      finding: {
        title: f.title,
        severity: f.severity,
        expected: f.expected,
        actual: f.actual,
        symptom_check: f.symptom_check,
        reported_steps: f.reported_steps,
      },
      steps: analysisSteps(this.d.db, steps, trigger?.id ?? f.reported_step_id),
      environment: {
        viewport: { width: persona?.viewport.width ?? 1280, height: persona?.viewport.height ?? 720 },
        locale: persona?.locale ?? 'en-US',
        timezone: persona?.timezone ?? 'UTC',
        app_clock: project.pinning.frozen_clock ?? null,
      },
      tried: layer === 'inferred' ? triedCandidates(a.hypotheses) : [],
      max: layer === 'recorded' ? policy.max_candidates : policy.max_hypotheses,
    };
    if (request.steps.length === 0) return this.escalate(f);
    const job = this.queueJob(f, 'analysis', layer, null, request);
    this.log('info', 'repro cause analysis asked', { finding_id: f.id, layer, job_id: job.id });
    return f;
  }

  /** The analysis request for an analysis job's JobAssignment (null for other jobs). */
  analysisRequest(job: Job): ReproAnalysisRequest | null {
    const row = this.layerJob(job.id);
    if (row?.kind !== 'analysis' || !row.request_json) return null;
    return JSON.parse(row.request_json) as ReproAnalysisRequest;
  }

  /** The repro plan for a layer replay job (null when the job is not one). */
  replayPlan(job: Job, base: ReproPlan): ReproPlan | null {
    const row = this.layerJob(job.id);
    if (row?.kind !== 'replay') return null;
    const h = this.f.get(row.finding_id).repro_analysis?.hypotheses.find((x) => x.id === row.hypothesis_id);
    if (!h) return null;
    return { ...base, path: h.path, purpose: 'shorten', hypothesis_id: h.id };
  }

  /** A `repro.analysis` message: the brain's candidates (best first) become hypotheses and are replayed in order. */
  onAnalysis(r: ReproAnalysisResult): Finding | null {
    const row = this.layerJob(r.job_id);
    if (row?.kind !== 'analysis' || row.done || row.finding_id !== r.finding_id) return null;
    this.markDone(row.job_id);
    const f = this.f.get(row.finding_id);
    const a = f.repro_analysis;
    if (a?.status !== 'running' || a.stage !== row.layer) return f;
    a.metrics.analyses++;
    const layer = row.layer as 'recorded' | 'inferred';
    const policy = this.d.policy().repro_layers;
    const max = layer === 'recorded' ? policy.max_candidates : policy.max_hypotheses;
    if (r.error || r.candidates.length === 0) {
      a.note = `${layer}: ${r.error ?? 'the brain returned no candidates'}`;
      return this.escalate(this.save(f.id, a));
    }
    const steps = sessionSteps(this.d.db, f.reported_session_id, f.reported_step_id);
    const phashOf = phashLookup(this.d.db);
    r.candidates.slice(0, max).forEach((c: ReproCandidate, i) => {
      const built = buildCandidatePath({ steps, causes: c.causes, setup: c.setup, memory: this.d.memory, phashOf, setupReason: c.summary });
      // A recorded candidate needs causes; an inferred one needs setup or causes (else it is the direct path again).
      const empty = layer === 'recorded' ? c.causes.length === 0 : c.causes.length === 0 && c.setup.length === 0;
      a.hypotheses.push(
        this.hypothesis(layer, i + 1, c.summary, c.causes, c.setup, empty ? { path: null, note: 'no causes or setup steps given' } : built),
      );
    });
    if (r.candidates.length > max) a.note = `${layer}: ${r.candidates.length - max} more candidates ignored (cap ${max})`;
    return this.next(this.save(f.id, a));
  }

  /** A layer job's repro job changed; terminal ones conclude the hypothesis (replay) or the stage (analysis). */
  onJob(job: Job): Finding | null {
    const row = this.layerJob(job.id);
    if (!row) return null;
    if (!TERMINAL_JOB.has(job.status) || row.done) return this.f.get(row.finding_id);
    this.markDone(row.job_id);
    const f = this.f.get(row.finding_id);
    const a = f.repro_analysis;
    if (a?.status !== 'running') return f;
    if (row.kind === 'analysis') {
      // Ended without an answer (an agent without the analysis, a crash, a stop): this layer gives nothing.
      if (a.stage !== row.layer) return f;
      a.note = `${row.layer}: the analysis job ${job.status} without an answer${job.outcome_summary ? ` (${job.outcome_summary})` : ''}`;
      return this.escalate(this.save(f.id, a));
    }
    const h = a.hypotheses.find((x) => x.id === row.hypothesis_id);
    if (h?.status !== 'running') return f;
    const outcomes = all<{ outcome: ReproAttemptOutcome | null }>(
      this.d.db,
      'SELECT outcome FROM repro_attempts WHERE job_id = ? ORDER BY started_at, id',
      job.id,
    ).map((x) => x.outcome);
    const v = replayVerdict(outcomes, this.d.policy().repro_attempts);
    h.status = v.status;
    h.attempts = v.attempts;
    h.reproduced = v.reproduced;
    h.ended_at = this.now();
    if (v.status === 'error')
      h.note = `the replay job ${job.status} without finished attempts${job.outcome_summary ? `: ${job.outcome_summary}` : ''}`;
    a.metrics.replays += v.attempts;
    if (v.status === 'reproduced') return this.finish(this.save(f.id, a), h, false);
    // Partial: keep the path, mark flaky, don't escalate.
    if (v.status === 'partial') return this.finish(this.save(f.id, a), h, true);
    return this.next(this.save(f.id, a));
  }

  private finish(f: Finding, win: Hyp, flaky: boolean): Finding {
    const a = f.repro_analysis!;
    const rel = flaky ? 'likely' : 'verified';
    for (const h of a.hypotheses)
      if (h.status === 'pending') {
        h.status = 'skipped';
        h.note = `${win.id} reproduced first`;
        h.ended_at = this.now();
      }
    a.status = 'done';
    a.layer = win.layer;
    a.verified = !flaky;
    a.flaky = flaky;
    a.cause = causeLine(win);
    a.short_path = win.path.map((s) => (s.role === 'cause' || s.role === 'setup' || s.trigger ? { ...s, relevance: rel } : s));
    a.full_path = markFullPath(a.full_path, win, rel);
    a.metrics.steps_after = a.short_path.length;
    const flakyNote = `${win.reproduced}/${win.attempts} attempts reproduced: the path is kept and marked flaky`;
    a.note = flaky ? (a.note ? `${flakyNote}. ${a.note}` : flakyNote) : a.note;
    a.ended_at = this.now();
    this.log('info', 'repro cause analysis done', { finding_id: f.id, layer: win.layer, flaky, steps: a.short_path.length });
    return this.done(this.save(f.id, a));
  }

  private finishUnexplained(f: Finding, note: string): Finding {
    const a = f.repro_analysis!;
    // The brain's best recorded pick, if any, marks its steps as likely relevant on the full path.
    const best = a.hypotheses.find((h) => h.layer === 'recorded' && h.rank === 1) ?? null;
    a.status = 'done';
    a.layer = 'unexplained' satisfies ReproLayer;
    a.verified = false;
    a.flaky = false;
    a.cause = null;
    a.full_path = markFullPath(a.full_path, best, 'likely');
    a.short_path = a.full_path;
    a.metrics.steps_after = a.short_path.length;
    a.note = a.note ? `${note}. ${a.note}` : note;
    a.ended_at = this.now();
    this.log('info', 'repro cause analysis unexplained', { finding_id: f.id });
    return this.done(this.save(f.id, a));
  }

  private done(f: Finding): Finding {
    if (this.d.onDone)
      this.d.onDone(f).catch((e) => this.log('warn', 'repro analysis follow-up failed', { finding_id: f.id, error: String(e) }));
    return f;
  }

  private save(id: string, a: ReproAnalysis): Finding {
    return this.f.patch(id, { repro_analysis: a });
  }

  private markDone(jobId: string): void {
    this.d.db.prepare('UPDATE repro_layer_jobs SET done = 1 WHERE job_id = ?').run(jobId);
  }

  /** Close the finding's open layer jobs (a re-run): queued ones are cancelled, late results are ignored. */
  private cancelOpenJobs(findingId: string): void {
    for (const r of all<{ job_id: string }>(
      this.d.db,
      'SELECT job_id FROM repro_layer_jobs WHERE finding_id = ? AND done = 0',
      findingId,
    )) {
      this.markDone(r.job_id);
      const job = this.d.store.job(r.job_id);
      if (job.status !== 'queued') continue;
      const cancelled: Job = {
        ...job,
        status: 'cancelled',
        ended_at: this.now(),
        outcome_summary: 'superseded by a new repro cause analysis',
      };
      this.d.store.putJob(cancelled);
      this.d.bus.publish(job.project_id, { type: 'job.updated', job: cancelled });
    }
  }
}
