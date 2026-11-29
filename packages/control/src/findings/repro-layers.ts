// The layered repro (docs/reference/findings.md#shortest-repro-path): the layers ARE the repro. A suspect that passed
// the gate (and is not a sighting of a finding already being verified) is verified by replaying the cheapest
// candidate path first, each on a fresh app, `policy.repro_attempts` times:
//
//   1 direct      sign-in + shortest map route to the trigger's from-screen + the trigger verbatim (no brain)
//   2 recorded    the brain picks the causal recorded steps; path = those steps, map routes between them, trigger
//   3 inferred    the brain gets everything layers 1 and 2 tried and returns hypotheses with setup steps
//   full          the full recorded path, last, as the safety net (with the AI-step and brain-guided fallbacks)
//
// The first candidate with ≥ confirm_min reproduced attempts confirms the finding at that layer (every attempt:
// verified; some: a flaky path). Only attempts that reached the trigger count: an attempt that never got there
// (wrong screen, stuck at sign-in, broken replay, lost job) is `inconclusive` and says nothing about the bug. When
// nothing confirms: some reproduced → flaky; some reached the trigger without the symptom → not_reproduced; none
// reached it → inconclusive with the most common reason. Each path is built right before its job runs, from the
// current map (`replayPlan`).
//
// The same machine also shortens the path of a finding confirmed before the layers were the repro (backfill and the
// dashboard's re-run): then nothing past layer 3 is tried and "nothing shorter" leaves the full path standing.
//
// Every candidate is a hypothesis in the finding's log (ReproAnalysis.hypotheses), replayed as an ordinary repro
// job. Layers 2 and 3 need the brain, which runs on agents: they are repro jobs whose assignment carries a
// ReproAnalysisRequest, answered by a `repro.analysis` message. `repro_layer_jobs` maps those jobs back.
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
  ReproResponse,
  ReproStep,
  ScreenDescription,
  SetupAction,
  Step,
  SymptomKind,
} from '@roverqa/shared';
import { type ReproAttemptOutcome, reproLayerState, stageName } from '@roverqa/shared';
import type { z } from 'zod';
import type { Db } from '../db/migrate.js';
import type { EventBus } from '../events.js';
import type { Memory } from '../memory/memory.js';
import type { RawStore } from '../store/raw.js';
import { all, json, one, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { ControlError } from '../util/errors.js';
import { newId } from '../util/ids.js';
import type { Findings } from './findings.js';
import { VERIFYING } from './findings.js';
import {
  fromScreen,
  isReplayable,
  NoRouteError,
  type PhashOf,
  phashLookup,
  preambleSteps,
  previousScreen,
  replayActions,
  routeSteps,
  sessionSteps,
  toReproStep,
} from './repro-plan.js';
import { confirmNeed, stopReason } from './timing.js';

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

/**
 * Everything Rover did from session start up to the trigger: every replayable step, roles set, no window. A change
 * symptom shown on another screen than the trigger's takes its before image at the last visit of that screen.
 */
export function fullRecordedPath(steps: Step[], phashOf: PhashOf | null, kind: SymptomKind | null = null): ReproStep[] {
  const replayable = steps.filter(isReplayable);
  const preamble = new Set(preambleSteps(steps).map((s) => s.id));
  const path = replayable.map((s, i) => {
    const trigger = i === replayable.length - 1;
    const step: ReproStep = { ...toReproStep(s, trigger, phashOf), role: trigger ? 'trigger' : preamble.has(s.id) ? 'preamble' : 'step' };
    return trigger ? { ...step, from_screen: fromScreen(steps, s, phashOf) } : step;
  });
  const screen = symptomScreen(steps, kind);
  if (screen) {
    const k = path.findLastIndex((x) => !x.trigger && x.expected_screen_id === screen);
    if (k >= 0) path[k] = { ...path[k]!, capture_before: true };
  }
  return path;
}

/**
 * A change symptom checked on another screen than the one its trigger was done on (delete in the list, the count on
 * the dashboard): that screen, which the path visits before the state changes to take the before image. Null when
 * the before image is the screen right before the trigger.
 */
export function symptomScreen(steps: Step[], kind: SymptomKind | null | undefined): string | null {
  if (kind !== 'change') return null;
  const trigger = steps.filter(isReplayable).at(-1);
  const after = trigger?.screen_at_capture.screen_id ?? null;
  return trigger && after && after !== previousScreen(steps, trigger) ? after : null;
}

/** Did the step type into a field or press a key (form state that isn't visible as navigation)? */
const typed = (s: Step): boolean => replayActions(s).some((a) => ['Input', 'ClearInput', 'KeyboardPress'].includes(a.action_type));

const typedTexts = (s: Step): string[] =>
  replayActions(s)
    .filter((a) => a.action_type === 'Input' && a.text && a.text.trim().length >= 3 && !/\{\{cred:/.test(a.text))
    .map((a) => a.text!.trim().toLowerCase());

/** The words a step acts on: its instruction and the content descriptions of its actions. */
const targetText = (s: Step): string =>
  [s.instruction ?? '', ...replayActions(s).map((a) => `${a.locate_prompt ?? ''} ${a.to_locate_prompt ?? ''}`)].join(' ').toLowerCase();

/**
 * The steps a chain of state changes needs besides the ones named (docs/reference/findings.md#layers), in recorded
 * order, each with why:
 * - the fields typed earlier on the same screen visit (the form a Save submits);
 * - the step that typed a name a needed step acts on ("delete Buy milk" needs the step that typed "Buy milk"), with
 *   the steps after it on that visit up to the one that left the screen (the Save that created it).
 * Repeated until nothing new is needed. The preamble and the trigger itself are never added.
 */
export function chainSteps(steps: Step[], needed: readonly string[], skip: ReadonlySet<string>): Map<string, string> {
  const replayable = steps.filter(isReplayable);
  const index = new Map(replayable.map((s, i) => [s.id, i]));
  // A visit: consecutive steps done from the same screen.
  const visit: number[] = [];
  let v = 0;
  replayable.forEach((s, i) => {
    if (i > 0 && previousScreen(steps, s) !== previousScreen(steps, replayable[i - 1]!)) v++;
    visit.push(v);
  });
  const out = new Map<string, string>();
  const have = new Set(needed);
  const queue = [...needed];
  const add = (i: number, why: string) => {
    const s = replayable[i]!;
    if (have.has(s.id) || skip.has(s.id)) return;
    have.add(s.id);
    out.set(s.id, why);
    queue.push(s.id);
  };
  while (queue.length) {
    const id = queue.shift()!;
    const i = index.get(id);
    if (i === undefined) continue;
    const s = replayable[i]!;
    const what = JSON.stringify((s.instruction ?? s.tool).slice(0, 80));
    for (let k = i - 1; k >= 0 && visit[k] === visit[i]; k--) if (typed(replayable[k]!)) add(k, `same form as ${what}`);
    const target = targetText(s);
    for (let k = 0; k < i; k++) {
      const name = typedTexts(replayable[k]!).find((t) => target.includes(t));
      if (!name) continue;
      // The typing step, then its visit up to the step that left the screen (the Save).
      for (let j = k; j < i && visit[j] === visit[k]; j++) {
        add(j, `creates "${name}", which ${what} uses`);
        const x = replayable[j]!;
        if (x.screen_at_capture.screen_id && x.screen_at_capture.screen_id !== previousScreen(steps, x)) break;
      }
    }
  }
  return new Map([...out].sort((a, b) => index.get(a[0])! - index.get(b[0])!));
}

/** The session's sign-in / setup: its recorded preamble, performed after every reset (JobAssignment.repro.setup). */
export function setupPath(steps: Step[], phashOf: PhashOf | null): ReproStep[] {
  const pre = preambleSteps(steps);
  const trigger = steps.filter(isReplayable).at(-1);
  // A bug on the start screen: its preamble runs up to the trigger, which is never part of the setup.
  return pre.filter((s) => s.id !== trigger?.id).map((s) => ({ ...toReproStep(s, false, phashOf), role: 'preamble' as const }));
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
  /** Screen names for the live follow-along ("step 3 of 7: Reports"). */
  names?: (screenId: string) => string | null;
  /** change: visit the symptom's screen before the state changes, for the before image (`capture_before`). */
  symptomKind?: SymptomKind | null;
}): PathResult {
  const replayable = p.steps.filter(isReplayable);
  const trigger = replayable.at(-1);
  if (!trigger) return { path: null, note: 'nothing replayable was recorded' };
  const byId = new Map(replayable.map((s) => [s.id, s]));
  const notes: string[] = [];
  const reasons = new Map<string, string>();
  /** Steps added for a chain of state changes (not named by the brain): the why. */
  const chainOf = new Map<string, string>();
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
  // Chains of state changes: what the named steps and the trigger need (the form they submit, the item they act on).
  // Layer 1 keeps only the trigger's own form: it has no history by definition.
  const direct = reasons.size === 0 && (p.setup ?? []).length === 0;
  const chain = chainSteps(p.steps, [...reasons.keys(), trigger.id], new Set([...inPreamble, trigger.id]));
  for (const [id, why] of chain) if (!direct || why.startsWith('same form')) chainOf.set(id, why);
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
    // The trigger: the agent checks the recorded from-screen before it (wrong screen = inconclusive, never "not reproduced").
    if (role === 'trigger') step.from_screen = fromScreen(p.steps, s, p.phashOf);
    const why = reasons.get(s.id) ?? chainOf.get(s.id);
    out.push({
      ...step,
      role: role === 'trigger' ? role : why ? 'cause' : role,
      ...(why && role !== 'trigger' ? { relevance: 'likely' as const, reason: why } : {}),
      ...(role === 'trigger' ? { relevance: 'likely' as const } : {}),
    });
    at = s.screen_at_capture.screen_id ?? at;
  };
  // The preamble up to the trigger when the bug is on the start screen, else the whole preamble.
  for (const s of preamble) {
    if (s.id === trigger.id) break;
    push(s, 'preamble');
  }
  // Route to the screen the step was done FROM (the recorded screen right before it), never to the screen it led to.
  const goTo = (s: Step): string | null => {
    const screen = previousScreen(p.steps, s);
    if (!screen) return null;
    try {
      out.push(...routeSteps(p.memory, at, screen, p.names));
      at = screen;
      return null;
    } catch (e) {
      if (!(e instanceof NoRouteError)) throw e;
      return `no route: no known route to the screen before "${s.instruction ?? s.tool}"`;
    }
  };
  // A change symptom on another screen: visit it before anything changes, for the before image.
  const screen = symptomScreen(p.steps, p.symptomKind);
  if (screen) {
    try {
      out.push(...routeSteps(p.memory, at, screen, p.names));
      at = screen;
      const last = out.at(-1);
      if (last) out[out.length - 1] = { ...last, capture_before: true };
      else notes.push('no step before the state change to take the before image on');
    } catch (e) {
      if (!(e instanceof NoRouteError)) throw e;
      notes.push('no known route to the symptom screen: the before image is the screen before the trigger');
    }
  }
  for (const s of replayable) {
    if (s.id === trigger.id || !(reasons.has(s.id) || chainOf.has(s.id)) || inPreamble.has(s.id)) continue;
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

/**
 * The time that really passed right before a step in the discovery session (from the step timestamps, the brain's
 * think time included): what a layer-3 wait in front of that step may use at most. `beforeStepId` null = the trigger.
 */
export function discoveryGap(steps: readonly Step[], beforeStepId: string | null): number {
  const i = beforeStepId ? steps.findIndex((s) => s.id === beforeStepId) : steps.findLastIndex(isReplayable);
  const prev = i > 0 ? steps[i - 1] : null;
  if (!prev?.ended_at || !steps[i]?.started_at) return 0;
  return Math.max(0, Date.parse(steps[i]!.started_at) - Date.parse(prev.ended_at));
}

const secs = (ms: number) => `${+(ms / 1000).toFixed(1)} s`;

/**
 * Why a hypothesis is not replayed: a setup wait longer than the time that passed at that point of the discovery
 * session (an invented idle time). null = fine.
 */
export function longWait(setup: readonly Setup[], steps: readonly Step[]): string | null {
  for (const x of setup) {
    if (x.action.kind !== 'wait' || !x.action.wait_ms) continue;
    const gap = discoveryGap(steps, x.before_step_id);
    if (x.action.wait_ms > gap)
      return `a wait of ${secs(x.action.wait_ms)} is longer than the ${secs(gap)} that passed there in the discovery session`;
  }
  return null;
}

/** One line naming the cause: the hypothesis summary for recorded, "needed: …" for inferred, null for direct. */
export function causeLine(hyp: Hyp): string | null {
  if (hyp.layer === 'direct') return null;
  const s = hyp.summary.trim().replace(/\.$/, '');
  if (hyp.layer === 'recorded') return s;
  return /^needed:/i.test(s) ? s : `needed: ${s.charAt(0).toLowerCase()}${s.slice(1)}`;
}

export interface AttemptResult {
  outcome: ReproAttemptOutcome | null;
  reason: string | null;
  /** The trigger's measured response (timing findings and second-click suspects). */
  response?: ReproResponse | null;
}

export interface ReplayVerdict {
  /** reproduced: ≥ need reproduced (confirms); partial: some but fewer; inconclusive: no attempt reached the trigger. */
  status: Extract<Hyp['status'], 'reproduced' | 'partial' | 'not_reproduced' | 'inconclusive' | 'error'>;
  /** Finished attempts (errors excluded). */
  attempts: number;
  reproduced: number;
  /** Attempts that reached the trigger (reproduced or not): the only ones that say something about the bug. */
  reached: number;
  /** Every reached attempt reproduced: the path is verified, not flaky. */
  verified: boolean;
  /** inconclusive: the most common reason no attempt reached the trigger. */
  reason: string | null;
}

/** The most common non-empty reason (first seen wins a tie). */
export function commonReason(reasons: readonly (string | null | undefined)[]): string | null {
  const n = new Map<string, number>();
  for (const r of reasons) if (r?.trim()) n.set(r.trim(), (n.get(r.trim()) ?? 0) + 1);
  let best: string | null = null;
  for (const [r, c] of n) if (best === null || c > n.get(best)!) best = r;
  return best;
}

/**
 * Verdict of one replay round. Errors (crash, stop) say nothing and don't count; `inconclusive` and the legacy
 * `path_failed` attempts never reached the trigger and don't count either. `need` reproduced attempts confirm.
 */
export function replayVerdict(results: readonly AttemptResult[], need: number): ReplayVerdict {
  const done = results.filter((r) => r.outcome !== null && r.outcome !== 'error');
  const reproduced = done.filter((r) => r.outcome === 'reproduced').length;
  const reached = reproduced + done.filter((r) => r.outcome === 'not_reproduced').length;
  const base = { attempts: done.length, reproduced, reached, verified: reached > 0 && reproduced === reached, reason: null };
  if (done.length === 0) return { ...base, status: 'error', verified: false };
  if (reached === 0)
    return {
      ...base,
      status: 'inconclusive',
      verified: false,
      reason: commonReason(done.map((r) => r.reason)) ?? 'the path never reached the trigger',
    };
  if (reproduced >= Math.max(1, need)) return { ...base, status: 'reproduced' };
  if (reproduced > 0) return { ...base, status: 'partial', verified: false };
  return { ...base, status: 'not_reproduced', verified: false };
}

// ------------------------------------------------------------------------------------------------ analysis request

/** Every recorded step with what Rover recorded about it, for the brain (see shared/repro-analysis.ts). */
export function analysisSteps(db: Db, steps: Step[], triggerId: string): AnalysisStep[] {
  const desc = (obsId: string | undefined): { d: ScreenDescription | null; scroll: ScrollState | null } => {
    if (!obsId) return { d: null, scroll: null };
    const r = one<Pick<RowOf<'observations'>, 'description_json' | 'scroll_json'>>(
      db,
      'SELECT description_json, scroll_json FROM observations WHERE id = ?',
      obsId,
    );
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
  /** A candidate layer, or `full` (the full recorded path, the verification's safety net). */
  layer: CandidateLayer | 'full';
  hypothesis_id: string | null;
  request_json: string | null;
  done: number;
  created_at: string;
}

/** The finding-level outcome of a verification, stored on the finding and applied by the findings flow (`pendingVerdict`). */
export interface Verdict {
  status: 'reproduced' | 'flaky' | 'not_reproduced' | 'inconclusive';
  /** One line for the finding's history ("layer 1 (direct): 3/3 attempts reproduced"). */
  summary: string;
  /** inconclusive: why no attempt reached the trigger. */
  reason: string | null;
}

const TERMINAL_JOB = new Set<Job['status']>(['completed', 'failed', 'cancelled']);
const NEXT: Record<ReproAnalysis['stage'] & string, 'recorded' | 'inferred' | null> = {
  direct: 'recorded',
  recorded: 'inferred',
  inferred: null,
  full: null,
};
const LAYER_NAME: Record<CandidateLayer | 'full', string> = {
  direct: `${stageName('direct')} (direct)`,
  recorded: `${stageName('recorded')} (recorded cause)`,
  inferred: `${stageName('inferred')} (inferred cause)`,
  full: 'the full recorded path',
};

/** The verification of a finding in these statuses is running: the layers decide its status. */
const verifying = (f: Pick<Finding, 'status'>) => VERIFYING.has(f.status);

export class ReproLayers {
  constructor(private readonly d: ReproLayersDeps) {}

  /** While a job end is being handled: side effects (bus events, scheduler ticks) wait for the commit. */
  private deferred: (() => void)[] | null = null;

  /** Run `fn` now, or after the commit of the job end being handled (dropped if that rolls back). */
  private afterCommit(fn: () => void): void {
    if (this.deferred) this.deferred.push(fn);
    else fn();
  }

  /**
   * Handle the end of a layer job all or nothing: marking it handled, the analysis and the verdict it produced are one
   * transaction. A throw rolls everything back, so the job stays unhandled and the findings flow's reconcile handles it
   * again; its bus events and scheduler tick are dropped with it.
   */
  private settle<T>(fn: () => T): T {
    if (this.deferred) return fn();
    const later: (() => void)[] = [];
    this.deferred = later;
    let out: T;
    try {
      out = this.d.db.transaction(fn)();
    } finally {
      this.deferred = null;
    }
    for (const run of later) run();
    return out;
  }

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
   * The verification verdict reached and not applied yet, if any (the findings flow moves the finding with it, then
   * calls clearVerdict in the same transaction). It is stored on the finding, so a restart or a throw does not lose it.
   */
  pendingVerdict(findingId: string): Verdict | null {
    const r = one<{ v: string | null }>(this.d.db, 'SELECT pending_verdict_json AS v FROM findings WHERE id = ?', findingId);
    return r?.v ? (JSON.parse(r.v) as Verdict) : null;
  }

  clearVerdict(findingId: string): void {
    this.d.db.prepare('UPDATE findings SET pending_verdict_json = NULL WHERE id = ?').run(findingId);
  }

  private setVerdict(findingId: string, v: Verdict): void {
    this.d.db.prepare('UPDATE findings SET pending_verdict_json = ? WHERE id = ?').run(json(v), findingId);
  }

  /** The recorded session the paths are built from: the finding's own, or the sighting `path_source` names. */
  sourceSteps(f: Finding): Step[] {
    const src = f.path_source && f.path_source !== f.id ? f.sightings?.find((s) => s.finding_id === f.path_source) : null;
    return src ? sessionSteps(this.d.db, src.session_id, src.step_id) : sessionSteps(this.d.db, f.reported_session_id, f.reported_step_id);
  }

  private screenName = (id: string): string | null =>
    one<{ name: string }>(this.d.db, 'SELECT name FROM screens WHERE id = ?', id)?.name ?? null;

  /** A fresh analysis record: the full path built from the recording, nothing tried yet. */
  private fresh(f: Finding, steps: Step[], stage: ReproAnalysis['stage']): ReproAnalysis {
    let full = fullRecordedPath(steps, phashLookup(this.d.db), f.symptom_kind ?? null);
    if (full.length === 0) full = f.repro_path.map((s) => ({ ...s, role: s.trigger ? ('trigger' as const) : ('step' as const) }));
    return {
      status: 'running',
      stage,
      layer: null,
      verified: false,
      flaky: false,
      cause: null,
      short_path: [],
      full_path: full,
      hypotheses: [],
      metrics: { replays: 0, analyses: 0, steps_before: full.length, steps_after: 0 },
      note: null,
      started_at: this.now(),
      ended_at: null,
    };
  }

  /** Layer 1: the trigger alone, reached by the shortest known route to its from-screen. */
  private directHypothesis(f: Finding, steps: Step[]): Hyp {
    const built = buildCandidatePath({
      steps,
      memory: this.d.memory,
      phashOf: phashLookup(this.d.db),
      names: this.screenName,
      symptomKind: f.symptom_kind ?? null,
    });
    const h = this.hypothesis('direct', 1, 'The trigger alone, reached by the shortest known route', [], [], built);
    if (!built.path) h.note = `layer 1 not possible: ${built.note}`;
    return h;
  }

  /**
   * Verify a suspect (status repro_queued): layer 1, 2, 3, then the full recorded path, stopping at the first that
   * confirms. With the layers turned off, only the full path is replayed (the pre-layers behaviour). The outcome is
   * stored on the finding (`pendingVerdict`) and applied by the findings flow.
   */
  verify(findingId: string): Finding {
    let f = this.f.get(findingId);
    if (!verifying(f)) throw new ControlError('conflict', `finding ${f.id} is ${f.status}; only a queued repro is verified`);
    this.cancelOpenJobs(f.id);
    this.clearVerdict(f.id);
    const steps = this.sourceSteps(f);
    const layered = this.d.policy().repro_layers.enabled && steps.some(isReplayable);
    const analysis = this.fresh(f, steps, layered ? 'direct' : 'full');
    if (!layered) {
      if (this.d.policy().repro_layers.enabled) analysis.note = 'nothing replayable was recorded: the reported steps are replayed';
      f = this.save(f.id, analysis);
      return this.replayFull(f);
    }
    analysis.hypotheses.push(this.directHypothesis(f, steps));
    f = this.save(f.id, analysis);
    this.log('info', 'verification started', { finding_id: f.id, steps: analysis.full_path.length });
    return this.next(f);
  }

  /**
   * Shorten the path of a confirmed or filed finding (backfill of findings confirmed before the layers were the
   * repro, and the dashboard's re-run). `force` re-runs a done analysis; otherwise one that has one is left alone.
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
    const steps = this.sourceSteps(f);
    const analysis = this.fresh(f, steps, 'direct');
    if (!steps.some(isReplayable)) {
      f = this.save(f.id, analysis);
      return this.finishUnexplained(f, 'nothing replayable was recorded: the reported path stands');
    }
    analysis.hypotheses.push(this.directHypothesis(f, steps));
    f = this.save(f.id, analysis);
    this.log('info', 'repro cause analysis started', { finding_id: f.id, steps: analysis.full_path.length });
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
    let to = a.stage === 'full' ? null : NEXT[a.stage!];
    if (to === 'inferred' && !policy.inferred) to = null;
    if (to) {
      a.stage = to;
      return this.askBrain(this.save(f.id, a), to);
    }
    if (verifying(f) && a.stage !== 'full') return this.replayFull(this.save(f.id, a));
    return this.noCandidateConfirmed(this.save(f.id, a), null);
  }

  /** Queue a repro job; `kind` replay replays a hypothesis or the full path, analysis asks the brain for candidates. */
  private queueJob(
    f: Finding,
    kind: 'replay' | 'analysis',
    layer: CandidateLayer | 'full',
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
    this.afterCommit(() => this.d.bus.publish(job.project_id, { type: 'job.updated', job }));
    return job;
  }

  /**
   * Let the scheduler place a job queued by queueJob. Called after the analysis that points at the job is saved: a
   * throw in the scheduler must not leave a queued job no hypothesis points at (the job stays queued for the next tick).
   */
  private place(f: Finding): Finding {
    this.afterCommit(() => {
      try {
        this.d.tick();
      } catch (e) {
        this.log('error', 'scheduler failed after a repro job was queued; the next tick places it', { finding_id: f.id, error: String(e) });
      }
    });
    return f;
  }

  private replay(f: Finding, h: Hyp): Finding {
    const a = f.repro_analysis!;
    const job = this.queueJob(f, 'replay', h.layer, h.id, null);
    h.status = 'running';
    h.job_id = job.id;
    this.log('info', 'repro layer replay queued', { finding_id: f.id, layer: h.layer, hypothesis_id: h.id, steps: h.path.length });
    return this.place(this.save(f.id, a));
  }

  /** The verification's safety net: the full recorded path, with the AI-step and brain-guided fallbacks. */
  private replayFull(f: Finding): Finding {
    const a = f.repro_analysis!;
    a.stage = 'full';
    const job = this.queueJob(f, 'replay', 'full', null, null);
    this.log('info', 'full recorded path replay queued', { finding_id: f.id, job_id: job.id, steps: a.full_path.length });
    return this.place(this.save(f.id, a));
  }

  private askBrain(f: Finding, layer: 'recorded' | 'inferred'): Finding {
    const a = f.repro_analysis!;
    const policy = this.d.policy().repro_layers;
    const steps = this.sourceSteps(f);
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
        ...(f.symptom_kind ? { symptom_kind: f.symptom_kind } : {}),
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
    return this.place(f);
  }

  /** The analysis request for an analysis job's JobAssignment (null for other jobs). */
  analysisRequest(job: Job): ReproAnalysisRequest | null {
    const row = this.layerJob(job.id);
    if (row?.kind !== 'analysis' || !row.request_json) return null;
    return JSON.parse(row.request_json) as ReproAnalysisRequest;
  }

  /**
   * The repro plan for a layer replay job (null when the job is not one). The path is built now, from the current
   * map (routes learned since the hypothesis was made count; a route that broke is avoided). When it can't be built
   * any more, the stored path runs and the hypothesis says so.
   */
  replayPlan(job: Job, base: ReproPlan): ReproPlan | null {
    const row = this.layerJob(job.id);
    if (row?.kind !== 'replay') return null;
    const f = this.f.get(row.finding_id);
    const a = f.repro_analysis;
    const steps = this.sourceSteps(f);
    const phashOf = phashLookup(this.d.db);
    if (row.layer === 'full') {
      const full = steps.some(isReplayable) ? fullRecordedPath(steps, phashOf, f.symptom_kind ?? null) : (a?.full_path ?? []);
      const path = full.length ? full : f.repro_path;
      return { ...base, path, purpose: 'confirm', hypothesis_id: null };
    }
    const h = a?.hypotheses.find((x) => x.id === row.hypothesis_id);
    if (!h || !a) return null;
    const built = buildCandidatePath({
      steps,
      causes: h.causes,
      setup: h.setup,
      memory: this.d.memory,
      phashOf,
      setupReason: h.layer === 'inferred' ? h.summary : null,
      names: this.screenName,
      symptomKind: f.symptom_kind ?? null,
    });
    if (built.path && pathSignature(built.path) !== pathSignature(h.path)) {
      h.path = built.path;
      h.note = h.note ? `${h.note}; rebuilt from the current map` : 'rebuilt from the current map';
      this.save(f.id, a);
    } else if (!built.path) {
      h.note = `${built.note}: replaying the path built earlier`;
      this.save(f.id, a);
    }
    return { ...base, path: h.path, purpose: 'shorten', hypothesis_id: h.id };
  }

  /** A `repro.analysis` message: the brain's candidates (best first) become hypotheses and are replayed in order. */
  onAnalysis(r: ReproAnalysisResult): Finding | null {
    return this.settle(() => this.handleAnalysis(r));
  }

  private handleAnalysis(r: ReproAnalysisResult): Finding | null {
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
    const steps = this.sourceSteps(f);
    const phashOf = phashLookup(this.d.db);
    r.candidates.slice(0, max).forEach((c: ReproCandidate, i) => {
      const built = buildCandidatePath({
        steps,
        causes: c.causes,
        setup: c.setup,
        memory: this.d.memory,
        phashOf,
        setupReason: c.summary,
        names: this.screenName,
        symptomKind: f.symptom_kind ?? null,
      });
      // A recorded candidate needs causes; an inferred one needs setup or causes (else it is the direct path again).
      const empty = layer === 'recorded' ? c.causes.length === 0 : c.causes.length === 0 && c.setup.length === 0;
      // Never an idle time longer than what really passed there in the discovery session.
      const tooLong = layer === 'inferred' ? longWait(c.setup, steps) : null;
      const skip = empty ? 'no causes or setup steps given' : tooLong;
      a.hypotheses.push(this.hypothesis(layer, i + 1, c.summary, c.causes, c.setup, skip ? { path: null, note: skip } : built));
    });
    if (r.candidates.length > max) a.note = `${layer}: ${r.candidates.length - max} more candidates ignored (cap ${max})`;
    return this.next(this.save(f.id, a));
  }

  private results(jobId: string): AttemptResult[] {
    return all<AttemptResult & { response_json: string | null }>(
      this.d.db,
      'SELECT outcome, reason, response_json FROM repro_attempts WHERE job_id = ? ORDER BY started_at, id',
      jobId,
    ).map(({ response_json, ...r }) => ({ ...r, response: response_json ? (JSON.parse(response_json) as ReproResponse) : null }));
  }

  private need(f: Finding): number {
    const p = this.d.policy();
    return confirmNeed(f, p.repro_confirm_min, p.repro_attempts);
  }

  /** A layer job's repro job changed; terminal ones conclude the hypothesis (replay) or the stage (analysis). */
  onJob(job: Job): Finding | null {
    return this.settle(() => this.handleJob(job));
  }

  private handleJob(job: Job): Finding | null {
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
    const results = this.results(job.id);
    const v = replayVerdict(results, this.need(f));
    a.metrics.replays += v.attempts;
    // A measured finding whose measurement and vision check disagreed on the same replay, or that busy replays could
    // have confirmed: more hypotheses would only repeat that. Stop with inconclusive and say why (timing.ts). A
    // replay where the element simply reacted is plain not_reproduced and escalation goes on.
    const stop = v.status !== 'reproduced' && verifying(f) ? stopReason(results, this.need(f)) : null;
    const lost = `the job ${job.status} without finished attempts${job.outcome_summary ? `: ${job.outcome_summary}` : ''}`;
    if (row.layer === 'full') {
      if (a.stage !== 'full') return f;
      if (v.status === 'reproduced') return this.finishFull(this.save(f.id, a), v);
      if (stop) return this.contradicted(this.save(f.id, a), LAYER_NAME.full, stop);
      a.note = [a.note, `full path: ${v.status === 'error' ? lost : verdictLine(v)}`].filter(Boolean).join('. ');
      return this.noCandidateConfirmed(this.save(f.id, a), v);
    }
    const h = a.hypotheses.find((x) => x.id === row.hypothesis_id);
    if (h?.status !== 'running') return f;
    // A lost job (crash, stop) never reached the trigger: inconclusive, like every other attempt that didn't get there.
    h.status = v.status === 'error' ? 'inconclusive' : v.status;
    h.attempts = v.attempts;
    h.reproduced = v.reproduced;
    h.ended_at = this.now();
    if (v.status === 'error') h.note = lost;
    else if (v.status === 'inconclusive') h.note = `inconclusive: ${v.reason}`;
    if (v.status === 'reproduced') return this.finish(this.save(f.id, a), h, !v.verified);
    if (stop) {
      h.status = 'inconclusive';
      h.note = `inconclusive: ${stop}`;
      return this.contradicted(this.save(f.id, a), LAYER_NAME[h.layer], stop);
    }
    // Partial (some but fewer than needed), not reproduced, inconclusive: the next candidate, the next layer.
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
    a.stage = win.layer;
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
    this.log('info', 'repro layer reproduced', { finding_id: f.id, layer: win.layer, flaky, steps: a.short_path.length });
    const status = verifying(f) ? (win.reproduced >= this.need(f) ? 'reproduced' : 'flaky') : null;
    if (status)
      this.setVerdict(f.id, {
        status,
        summary: `${LAYER_NAME[win.layer]}: ${win.reproduced}/${win.attempts} attempts reproduced`,
        reason: null,
      });
    return this.done(this.save(f.id, a));
  }

  /** The full recorded path confirmed it: nothing shorter did, so the full path stands (unexplained). */
  private finishFull(f: Finding, v: ReplayVerdict): Finding {
    const a = f.repro_analysis!;
    const best = a.hypotheses.find((h) => h.layer === 'recorded' && h.rank === 1) ?? null;
    a.status = 'done';
    a.layer = 'unexplained' satisfies ReproLayer;
    a.verified = v.verified;
    a.flaky = !v.verified;
    a.cause = null;
    a.full_path = markFullPath(a.full_path, best, 'likely');
    a.short_path = a.full_path;
    a.metrics.steps_after = a.short_path.length;
    a.note = [`no shorter path reproduced; the full recorded path did (${verdictLine(v)})`, a.note].filter(Boolean).join('. ');
    a.ended_at = this.now();
    this.setVerdict(f.id, { status: 'reproduced', summary: `${LAYER_NAME.full}: ${verdictLine(v)}`, reason: null });
    return this.done(this.save(f.id, a));
  }

  /**
   * Nothing confirmed. While verifying: the best partial candidate makes it flaky; else any attempt that reached the
   * trigger without the symptom makes it not reproduced; else (nothing ever got there) inconclusive with the most
   * common reason. After confirmation (shortening): a partial path is kept as flaky, else the full path stands.
   */
  private noCandidateConfirmed(f: Finding, full: ReplayVerdict | null): Finding {
    const a = f.repro_analysis!;
    const partial = a.hypotheses
      .filter((h) => h.status === 'partial')
      .sort((x, y) => y.reproduced / Math.max(1, y.attempts) - x.reproduced / Math.max(1, x.attempts))[0];
    if (!verifying(f)) {
      if (partial) return this.finish(f, partial, true);
      return this.finishUnexplained(f, 'nothing shorter reproduced: the full recorded path stands');
    }
    const jobs = all<{ job_id: string }>(
      this.d.db,
      "SELECT job_id FROM repro_layer_jobs WHERE finding_id = ? AND kind = 'replay' AND created_at >= ?",
      f.id,
      a.started_at,
    );
    const results = jobs.flatMap((j) => this.results(j.job_id));
    const reached = results.filter((r) => r.outcome === 'reproduced' || r.outcome === 'not_reproduced').length;
    const anyReproduced = results.some((r) => r.outcome === 'reproduced') || (full?.reproduced ?? 0) > 0;
    a.status = 'done';
    a.verified = false;
    a.flaky = anyReproduced;
    a.cause = null;
    a.ended_at = this.now();
    if (partial || anyReproduced) {
      const win = partial ?? null;
      if (win) {
        a.layer = win.layer;
        a.short_path = win.path;
        a.full_path = markFullPath(a.full_path, win, 'likely');
      } else {
        a.layer = 'unexplained';
        a.short_path = a.full_path;
      }
      a.metrics.steps_after = a.short_path.length;
      const where = win ? LAYER_NAME[win.layer] : LAYER_NAME.full;
      const counts = win ? `${win.reproduced}/${win.attempts}` : full ? `${full.reproduced}/${full.attempts}` : '';
      this.setVerdict(f.id, { status: 'flaky', summary: `${where}: ${counts} attempts reproduced (fewer than needed)`, reason: null });
    } else if (reached > 0) {
      // Every layer-3 hypothesis the cap allows was tried: say so ("Cause not found", retryable), never silently.
      const max = this.d.policy().repro_layers.max_hypotheses;
      const capped = a.hypotheses.filter((h) => h.layer === 'inferred').length >= max;
      a.layer = capped ? 'unexplained' : null;
      if (capped) a.note = [`cause not found: the ${max} hypotheses the cap allows were tried`, a.note].filter(Boolean).join('. ');
      this.setVerdict(f.id, {
        status: 'not_reproduced',
        summary: `${reached} attempt${reached === 1 ? '' : 's'} reached the trigger; none showed the symptom${capped ? `; cause not found (hypothesis cap ${max} reached)` : ''}`,
        reason: null,
      });
    } else {
      a.layer = null;
      const reason =
        commonReason(results.filter((r) => r.outcome === 'inconclusive' || r.outcome === 'path_failed').map((r) => r.reason)) ??
        (results.length === 0 ? 'no attempt finished (the repro jobs were lost)' : 'the path never reached the trigger');
      this.setVerdict(f.id, { status: 'inconclusive', summary: reason, reason });
    }
    this.log('info', 'verification ended without confirmation', { finding_id: f.id, verdict: this.pendingVerdict(f.id)?.status });
    return this.save(f.id, a);
  }

  /** A measured round that can't be settled by more hypotheses (`stopReason`): inconclusive, no further ones. */
  private contradicted(f: Finding, where: string, why: string): Finding {
    const a = f.repro_analysis!;
    for (const h of a.hypotheses)
      if (h.status === 'pending') {
        h.status = 'skipped';
        h.note = `not tried: ${why}`;
        h.ended_at = this.now();
      }
    const reason = `${where}: ${why}`;
    a.status = 'done';
    a.layer = null;
    a.verified = false;
    a.flaky = false;
    a.cause = null;
    a.note = [reason, a.note].filter(Boolean).join('. ');
    a.ended_at = this.now();
    this.setVerdict(f.id, { status: 'inconclusive', summary: reason, reason });
    this.log('info', 'verification inconclusive, stopped', { finding_id: f.id, why });
    return this.save(f.id, a);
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
    // While verifying, the flow files the issue after confirmation; the follow-up is for findings already filed.
    const onDone = this.d.onDone;
    if (onDone && !verifying(f))
      this.afterCommit(() => {
        onDone(f).catch((e) => this.log('warn', 'repro analysis follow-up failed', { finding_id: f.id, error: String(e) }));
      });
    return f;
  }

  private save(id: string, a: ReproAnalysis): Finding {
    return this.f.patch(id, { repro_analysis: a });
  }

  private markDone(jobId: string): void {
    this.d.db.prepare('UPDATE repro_layer_jobs SET done = 1 WHERE job_id = ?').run(jobId);
  }

  /**
   * The user ended a running verification (rejected the finding, or marked it a known limit): its queued layer jobs
   * are cancelled, late results of the ones already handed out are ignored, and no further layer is tried.
   */
  stopVerification(findingId: string, why: string): Finding {
    return this.settle(() => this.stop(findingId, why));
  }

  private stop(findingId: string, why: string): Finding {
    this.cancelOpenJobs(findingId, why);
    this.clearVerdict(findingId);
    const f = this.f.get(findingId);
    const a = f.repro_analysis;
    if (a?.status !== 'running') return f;
    for (const h of a.hypotheses)
      if (h.status === 'pending' || h.status === 'running') {
        h.status = 'skipped';
        h.note = `not tried: ${why}`;
        h.ended_at = this.now();
      }
    a.status = 'done';
    a.note = [why, a.note].filter(Boolean).join('. ');
    a.ended_at = this.now();
    this.log('info', 'verification stopped', { finding_id: f.id, why });
    return this.save(f.id, a);
  }

  /** Close the finding's open layer jobs (a re-run): queued ones are cancelled, late results are ignored. */
  private cancelOpenJobs(findingId: string, why = 'superseded by a new verification'): void {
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
        outcome_summary: why,
      };
      this.d.store.putJob(cancelled);
      this.afterCommit(() => this.d.bus.publish(job.project_id, { type: 'job.updated', job: cancelled }));
    }
  }
}

/** "2/3 attempts reproduced" (+ how many never reached the trigger). */
function verdictLine(v: ReplayVerdict): string {
  const missed = v.attempts - v.reached;
  return `${v.reproduced}/${v.attempts} attempts reproduced${missed ? `, ${missed} did not reach the trigger` : ''}`;
}
