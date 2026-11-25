// "Steps to reproduce" with the repro cause analysis (docs/findings.md#shortest-repro-path): the layer badge, a
// Short path / Full path toggle (short by default when verified), each needed step marked verified or likely with
// its reason, runs of not-needed steps folded in the full path, the hypothesis log (collapsed), and "Analyze" for
// findings that were never analysed. Without an analysis it shows the repro path as before.
import {
  type EvidenceStep,
  type EvidenceStepSources,
  evidenceSteps,
  type Finding,
  type ReproAnalysis,
  type ReproStep,
} from '@roverqa/shared';
import { useState } from 'react';
import { useM } from '../../data/hooks.js';
import { EvidenceSteps, type StepDecoration, type StepFold } from '../evidence/EvidenceSteps.js';
import { ErrorNote } from '../ui.js';
import { HypothesisLog } from './HypothesisLog.js';
import {
  canAnalyze,
  defaultPathView,
  foldRuns,
  hasShortPath,
  LAYER_LOOK,
  type PathView,
  ROLE_LABEL,
  reproState,
  stepMark,
} from './model.js';
import { ReproBadge } from './ReproBadge.js';
import './repro.css';

export function ReproSteps(props: {
  finding: Finding;
  /** The repro path's steps as today (shared `evidenceSteps` with the latest repro session's screenshots). */
  steps: readonly EvidenceStep[];
  url: (sha256: string) => string;
  screenThumb: EvidenceStepSources['screenThumb'];
}) {
  // Keyed by finding: the chosen view resets when another finding is selected.
  return <ReproStepsInner key={props.finding.id} {...props} />;
}

function ReproStepsInner({
  finding: f,
  steps,
  url,
  screenThumb,
}: {
  finding: Finding;
  steps: readonly EvidenceStep[];
  url: (sha256: string) => string;
  screenThumb: EvidenceStepSources['screenThumb'];
}) {
  const state = reproState(f);
  const [chosen, setChosen] = useState<PathView | null>(null);
  const action = useM('findingAction', ['listFindings', 'getFinding']);
  const analyze = () => action.mutate({ params: { finding_id: f.id }, body: { action: 'analyze_repro', note: null } });
  const analyzable = canAnalyze(f);

  if (state.kind !== 'done') {
    return (
      <>
        {state.kind !== 'none' && (
          <div className={`repro-banner ${state.kind}`} data-testid="repro-banner">
            <ReproBadge finding={f} />
            <span className="spacer" />
            {state.kind !== 'pending' && (
              <button
                type="button"
                className="btn sm"
                disabled={!analyzable || action.isPending}
                title={analyzable ? undefined : 'Only confirmed or filed findings can be analyzed'}
                onClick={analyze}
                data-testid="repro-analyze"
              >
                {state.kind === 'error' ? 'Analyze again' : 'Analyze'}
              </button>
            )}
            <p className="repro-banner-text">
              {state.kind === 'not_analyzed' && 'Shown: the recorded repro path. Analyze to find the shortest path that still reproduces.'}
              {state.kind === 'pending' && 'Replaying shorter candidates; the steps below are the recorded repro path meanwhile.'}
              {state.kind === 'error' && 'The analysis gave up; the steps below are the recorded repro path.'}
            </p>
          </div>
        )}
        <ErrorNote error={action.error} />
        <EvidenceSteps findingId={f.id} steps={steps} url={url} />
      </>
    );
  }

  const a = state.analysis;
  const short = hasShortPath(a);
  const view: PathView = short ? (chosen ?? defaultPathView(a)) : 'full';
  const path = view === 'short' ? a.short_path : a.full_path;
  const rows = evidenceSteps({ ...f, repro_path: path }, { screenThumb });
  const marks = path.map(stepMark);
  const folds: StepFold[] =
    view === 'full' && state.layer !== 'unexplained'
      ? foldRuns(marks).map((r) => ({ ...r, label: `${r.end - r.start + 1} steps not needed for the bug` }))
      : [];
  const decorate = (_: EvidenceStep, i: number): StepDecoration | null => {
    const step: ReproStep | undefined = path[i];
    if (!step) return null; // the symptom row
    const m = marks[i]!;
    const quiet = view === 'full' && !m.relevant && state.layer !== 'unexplained';
    return {
      className: [quiet ? 'quiet' : '', m.relevance ?? ''].join(' '),
      data: { 'data-relevance': m.relevance ?? 'none', 'data-role': m.role ?? 'step' },
      head:
        m.relevance || (m.role && m.role !== 'step') ? (
          <>
            {m.role && m.role !== 'step' && <span className={`step-role ${m.role}`}>{ROLE_LABEL[m.role]}</span>}
            {m.relevance === 'verified' && (
              <span className="badge accent step-relevance" title="Part of a short path that passed the full replay">
                verified
              </span>
            )}
            {m.relevance === 'likely' && (
              <span className="badge info step-relevance likely" title="The analysis picked it; no passing replay proves it yet">
                likely
              </span>
            )}
          </>
        ) : null,
      note: m.reason ? <>Why: {m.reason}</> : null,
    };
  };

  return (
    <>
      <div className={`repro-banner done ${state.layer}`} data-testid="repro-banner" data-layer={state.layer}>
        <ReproBadge finding={f} />
        <span className="spacer" />
        {short && (
          <fieldset className="seg">
            <legend className="sr-only">Repro path</legend>
            {(['short', 'full'] as const).map((v) => (
              <button
                key={v}
                type="button"
                className={`seg-btn ${view === v ? 'active' : ''}`}
                aria-pressed={view === v}
                onClick={() => setChosen(v)}
                data-testid={`path-${v}`}
              >
                {v === 'short' ? `Short path · ${a.short_path.length}` : `Full path · ${a.full_path.length}`}
              </button>
            ))}
          </fieldset>
        )}
        <button
          type="button"
          className="btn sm ghost"
          disabled={!analyzable || action.isPending}
          onClick={analyze}
          title="Run the analysis again (replaces the hypothesis log)"
          data-testid="repro-analyze"
        >
          Analyze again
        </button>
        <p className="repro-banner-text">{bannerText(a)}</p>
      </div>
      <ErrorNote error={action.error} />
      <EvidenceSteps key={view} findingId={f.id} steps={rows} url={url} decorate={decorate} folds={folds} />
      <HypothesisLog finding={f} analysis={a} />
    </>
  );
}

function bannerText(a: ReproAnalysis): string {
  const layer = a.layer!;
  const n = (k: number) => `${k} step${k === 1 ? '' : 's'}`;
  if (layer === 'unexplained')
    return `No shorter path reproduced, so all ${n(a.full_path.length)} stay. Worth a look by hand: the hypothesis log shows the ${a.hypotheses.length} candidates tried.`;
  const parts = [`${n(a.short_path.length)} instead of ${a.full_path.length}`];
  parts.push(a.verified ? 'verified by replay' : a.flaky ? 'reproduced in some attempts only' : 'not verified yet');
  if (layer === 'recorded' && a.cause) parts.push(a.cause);
  if (layer !== 'inferred' && layer !== 'recorded') parts.push(LAYER_LOOK[layer].help);
  return parts.join(' · ');
}
