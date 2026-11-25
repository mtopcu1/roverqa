// Repro cause analysis in the dashboard (docs/findings.md#shortest-repro-path): what a finding's analysis looks like
// in the findings list, on the finding page and in the map's Flows lanes. Pure: no React, unit-tested.
import {
  type Finding,
  type HypothesisStatus,
  REPRO_LAYER_UI,
  type ReproAnalysis,
  type ReproHypothesis,
  type ReproLayer,
  type ReproStep,
  type ReproStepRole,
  type StepRelevance,
} from '@roverqa/shared';
import type { Tone } from '../../data/derive.js';

/** Where a finding stands in the repro cause analysis. */
export type ReproState =
  /** Not confirmed (yet): the analysis only runs on confirmed findings. */
  | { kind: 'none' }
  /** Confirmed or filed before the analysis existed (or with it turned off): offer "Analyze". */
  | { kind: 'not_analyzed' }
  | { kind: 'pending'; analysis: ReproAnalysis }
  | { kind: 'error'; analysis: ReproAnalysis }
  | { kind: 'done'; analysis: ReproAnalysis; layer: ReproLayer };

const ANALYSABLE: readonly Finding['status'][] = ['confirmed', 'filed', 'finished'];

export function reproState(f: Pick<Finding, 'status' | 'repro_analysis'>): ReproState {
  const a = f.repro_analysis;
  if (!a) return ANALYSABLE.includes(f.status) ? { kind: 'not_analyzed' } : { kind: 'none' };
  if (a.status === 'queued' || a.status === 'running') return { kind: 'pending', analysis: a };
  if (a.status === 'done' && a.layer) return { kind: 'done', analysis: a, layer: a.layer };
  return { kind: 'error', analysis: a };
}

/** The `analyze_repro` action is allowed (contract: confirmed or filed) and nothing is running. */
export function canAnalyze(f: Pick<Finding, 'status' | 'repro_analysis'>): boolean {
  const s = reproState(f);
  return (f.status === 'confirmed' || f.status === 'filed') && s.kind !== 'pending';
}

export const isUnexplained = (f: Pick<Finding, 'repro_analysis'>): boolean =>
  f.repro_analysis?.status === 'done' && f.repro_analysis.layer === 'unexplained';

/**
 * Layer look: direct and recorded are calm (neutral), inferred is distinct (violet) with the winning hypothesis,
 * unexplained is the strongest treatment (warn + icon).
 */
export const LAYER_LOOK: Record<ReproLayer, { label: string; short: string; tone: Tone; strong: boolean; help: string }> = {
  direct: {
    label: REPRO_LAYER_UI.direct.label,
    short: 'Direct',
    tone: 'neutral',
    strong: false,
    help: 'Needs no history: the shortest route to the screen and the trigger reproduce it',
  },
  recorded: {
    label: REPRO_LAYER_UI.recorded.label,
    short: 'Recorded',
    tone: 'neutral',
    strong: false,
    help: 'Some recorded steps create the state the bug needs',
  },
  inferred: {
    label: REPRO_LAYER_UI.inferred.label,
    short: 'Inferred',
    tone: 'violet',
    strong: false,
    help: 'The cause is not a recorded step (time, click speed, scroll, reload …): a tested hypothesis reproduced it',
  },
  unexplained: {
    label: REPRO_LAYER_UI.unexplained.label,
    short: 'Unexplained',
    tone: 'warn',
    strong: true,
    help: 'Nothing shorter reproduced: look at this one by hand',
  },
};

const STAGE_LABEL: Record<NonNullable<ReproAnalysis['stage']>, string> = {
  direct: 'trying Direct',
  recorded: 'trying recorded causes',
  inferred: 'testing hypotheses',
};

export interface ReproBadgeView {
  label: string;
  tone: Tone;
  /** Strongest treatment (unexplained): icon + border. */
  strong: boolean;
  /** One line under the badge (inferred: the winning hypothesis). */
  line: string | null;
  /** Tooltip / accessible description. */
  title: string;
  /** Data attribute for tests and styling. */
  key: ReproLayer | 'not_analyzed' | 'pending' | 'error';
}

/** The badge for a finding's repro state; null when the finding isn't confirmed. */
export function reproBadge(f: Pick<Finding, 'status' | 'repro_analysis'>): ReproBadgeView | null {
  const s = reproState(f);
  switch (s.kind) {
    case 'none':
      return null;
    case 'not_analyzed':
      return {
        key: 'not_analyzed',
        label: 'Not analyzed yet',
        tone: 'neutral',
        strong: false,
        line: null,
        title: 'The shortest repro path has not been searched for this finding',
      };
    case 'pending':
      return {
        key: 'pending',
        label: s.analysis.stage ? `Analyzing: ${STAGE_LABEL[s.analysis.stage]}` : 'Analysis queued',
        tone: 'info',
        strong: false,
        line: null,
        title: 'Looking for the shortest path that still reproduces the bug',
      };
    case 'error':
      return {
        key: 'error',
        label: 'Analysis failed',
        tone: 'danger',
        strong: false,
        line: s.analysis.note,
        title: s.analysis.note ?? 'The repro cause analysis gave up',
      };
    case 'done': {
      const look = LAYER_LOOK[s.layer];
      const flaky = s.analysis.flaky ? ' · flaky' : '';
      return {
        key: s.layer,
        label: `${look.label}${flaky}`,
        tone: look.tone,
        strong: look.strong,
        line: s.layer === 'inferred' ? s.analysis.cause : null,
        title: look.help,
      };
    }
  }
}

/** Why a step is in the path, as a short label. */
export const ROLE_LABEL: Record<ReproStepRole, string> = {
  preamble: 'start',
  route: 'route',
  step: 'step',
  cause: 'cause',
  setup: 'setup',
  trigger: 'trigger',
};

export interface StepMark {
  role: ReproStepRole | null;
  relevance: StepRelevance | null;
  reason: string | null;
  /** Needed for the bug: a cause, setup or trigger step, or anything the analysis marked. */
  relevant: boolean;
}

export function stepMark(s: ReproStep): StepMark {
  const role = s.role ?? (s.trigger ? 'trigger' : null);
  const relevance = s.relevance ?? null;
  return {
    role,
    relevance,
    reason: s.reason ?? null,
    relevant: relevance !== null || role === 'cause' || role === 'setup' || role === 'trigger',
  };
}

/** Runs of consecutive not-needed steps (index ranges, inclusive) of at least `min` steps: they fold in the full path. */
export function foldRuns(marks: readonly Pick<StepMark, 'relevant'>[], min = 2): { start: number; end: number }[] {
  const runs: { start: number; end: number }[] = [];
  let start = -1;
  marks.forEach((m, i) => {
    if (!m.relevant && start < 0) start = i;
    if ((m.relevant || i === marks.length - 1) && start >= 0) {
      const end = m.relevant ? i - 1 : i;
      if (end - start + 1 >= min) runs.push({ start, end });
      start = -1;
    }
  });
  return runs;
}

export type PathView = 'short' | 'full';

/** A short path to show next to the full one: analysis done with a layer that shortened it. */
export function hasShortPath(a: ReproAnalysis | null | undefined): a is ReproAnalysis {
  return !!a && a.status === 'done' && !!a.layer && a.layer !== 'unexplained' && a.short_path.length > 0;
}

/** Short when it is verified (passed the full replay), full otherwise. */
export function defaultPathView(a: ReproAnalysis | null | undefined): PathView {
  return hasShortPath(a) && a.verified ? 'short' : 'full';
}

export const HYPOTHESIS_LOOK: Record<HypothesisStatus, { label: string; tone: Tone }> = {
  pending: { label: 'Pending', tone: 'neutral' },
  running: { label: 'Replaying', tone: 'info' },
  reproduced: { label: 'Reproduced', tone: 'accent' },
  partial: { label: 'Partly reproduced', tone: 'warn' },
  not_reproduced: { label: 'Not reproduced', tone: 'neutral' },
  path_failed: { label: 'Path failed', tone: 'danger' },
  skipped: { label: 'Skipped', tone: 'neutral' },
  error: { label: 'Error', tone: 'danger' },
};

/** "Reproduced 3/3", "Skipped". */
export function hypothesisResult(h: Pick<ReproHypothesis, 'status' | 'attempts' | 'reproduced'>): string {
  const look = HYPOTHESIS_LOOK[h.status];
  return h.attempts ? `${look.label} ${h.reproduced}/${h.attempts}` : look.label;
}

/** The hypothesis whose path won (the first fully reproduced one), if any. */
export function winningHypothesis(a: ReproAnalysis): ReproHypothesis | null {
  return a.hypotheses.find((h) => h.status === 'reproduced') ?? null;
}

/** The step a cause or setup action refers to, as "step 6 · Confirm the delete". */
export function stepRef(a: ReproAnalysis, stepId: string | null): string {
  if (stepId === null) return 'right before the trigger';
  const i = a.full_path.findIndex((s) => s.source_step_id === stepId);
  return i < 0 ? stepId : `step ${i + 1} · ${a.full_path[i]!.instruction}`;
}

/** Counts for the findings page: how many findings are unexplained (their own filter chip). */
export const countUnexplained = (fs: readonly Pick<Finding, 'repro_analysis'>[]): number => fs.filter(isUnexplained).length;

/** The findings page list filter: a status group, or the repro filter `unexplained`. */
export function filterFindings<F extends Pick<Finding, 'status' | 'repro_analysis'>>(
  all: readonly F[],
  group: string,
  groupOf: (status: Finding['status']) => string,
): F[] {
  if (group === 'unexplained') return all.filter(isUnexplained);
  if (group === 'all') return [...all];
  return all.filter((f) => groupOf(f.status) === group);
}
