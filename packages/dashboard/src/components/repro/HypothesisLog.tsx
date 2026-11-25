// The hypothesis log of a finding's repro cause analysis, collapsed by default: every candidate path and hypothesis,
// why it was tried, and what its replay did. Downloadable as JSON (the same entry as the project export
// `GET /projects/{id}/findings/repro-log`).
import { type Finding, REPRO_LAYER_UI, type ReproAnalysis, reproLogEntry } from '@roverqa/shared';
import { Badge } from '../ui.js';
import { HYPOTHESIS_LOOK, hypothesisResult, stepRef } from './model.js';
import './repro.css';

const fmtWait = (ms: number | null) => (ms === null ? '' : ms >= 1000 ? ` (${Math.round(ms / 100) / 10} s)` : ` (${ms} ms)`);

export function HypothesisLog({ finding: f, analysis: a }: { finding: Finding; analysis: ReproAnalysis }) {
  const entry = reproLogEntry(f);
  const href = entry ? `data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(entry, null, 2))}` : null;
  const m = a.metrics;
  return (
    <details className="hyp-log" data-testid="hypothesis-log">
      <summary>
        <span className="caret" aria-hidden="true" />
        Hypothesis log
        <span className="muted">
          {' '}
          · {a.hypotheses.length} tried · {m.replays} replays · {m.analyses} analyses · {m.steps_before} → {m.steps_after} steps
        </span>
      </summary>
      <ol className="hyp-list">
        {a.hypotheses.map((h) => {
          const look = HYPOTHESIS_LOOK[h.status];
          return (
            <li key={h.id} className={`hyp ${h.status}`} data-testid="hypothesis" data-status={h.status}>
              <div className="hyp-head">
                <span className="hyp-layer">
                  {REPRO_LAYER_UI[h.layer].label} #{h.rank}
                </span>
                <Badge tone={look.tone}>{hypothesisResult(h)}</Badge>
              </div>
              <div className="hyp-summary">{h.summary}</div>
              {h.causes.length > 0 && (
                <ul className="hyp-detail">
                  {h.causes.map((c) => (
                    <li key={c.step_id}>
                      <span className="secondary">{stepRef(a, c.step_id)}</span>: {c.reason}
                    </li>
                  ))}
                </ul>
              )}
              {h.setup.length > 0 && (
                <ul className="hyp-detail">
                  {h.setup.map((s, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: setup actions are positional
                    <li key={i}>
                      <span className="secondary">
                        {s.action.kind}
                        {fmtWait(s.action.wait_ms)}, {stepRef(a, s.before_step_id)}
                      </span>
                      : {s.action.instruction}
                    </li>
                  ))}
                </ul>
              )}
              {h.note && <div className="meta">{h.note}</div>}
            </li>
          );
        })}
      </ol>
      {a.note && <p className="meta">{a.note}</p>}
      {href && (
        <a className="btn sm" href={href} download={`finding-${f.id}-repro-log.json`} data-testid="hypothesis-log-download">
          Download log (JSON)
        </a>
      )}
    </details>
  );
}
