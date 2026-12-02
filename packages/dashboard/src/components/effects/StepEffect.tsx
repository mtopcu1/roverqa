// What a step's act did, from the engine (listSessionEffects): a line under the step row (summary, confidence, leads)
// and, for the selected step, the before and after frames with the regions outlined and a "What changed" card.
// Without an engine that offers the view, `useStepEffects` is empty and nothing here renders.
import type { ActEffect } from '@roverqa/shared';
import { Link } from 'react-router';
import {
  effectsByStep,
  effectTimings,
  type FrameBox,
  leadHref,
  legendKinds,
  outcomeText,
  regionKind,
  regionsOn,
  settleText,
} from '../../data/effects-view.js';
import { useQ } from '../../data/hooks.js';
import { Confidence } from '../leads/Confidence.js';
import { Card } from '../ui.js';
import { OutlinedFrame, RegionLegend } from './OutlinedFrame.js';
import './effects.css';

/** The effects of a session's acts by step id (one shared query for the rows and the detail). */
export function useStepEffects(sessionId: string | null | undefined): Map<string, ActEffect> {
  const q = useQ('listSessionEffects', sessionId ? { params: { session_id: sessionId } } : null);
  return effectsByStep(q.data);
}

/** Under a step row's header: what the act did and how sure the engine is. */
export function StepEffectLine({ effect }: { effect: ActEffect }) {
  return (
    <span className="step-effect" data-testid="step-effect">
      <span className="effect-summary">{effect.summary}</span>
      <Confidence score={effect.confidence.score} reason={effect.confidence.reason_code} compact />
    </span>
  );
}

/** The leads an act raised, beside the row (links can't sit inside the row's button). */
export function StepLeadBadges({ effect }: { effect: ActEffect }) {
  if (!effect.lead_ids.length) return null;
  return (
    <span className="step-leads">
      {effect.lead_ids.map((id, i) => (
        <Link key={id} className="badge warn" to={leadHref(id)} data-testid="step-lead">
          {effect.lead_ids.length > 1 ? `Lead ${i + 1}` : 'Lead'}
          <span className="sr-only"> raised by this step</span>
        </Link>
      ))}
    </span>
  );
}

const boxes = (effect: ActEffect, frame: 'before' | 'after'): FrameBox[] =>
  regionsOn(effect, frame).map((r, i) => ({ key: `${frame}-${i}`, kind: regionKind(r.kind), rect: r.rect, label: r.label }));

/** The selected step's before and after frames, with what was clicked, removed, changed and new outlined. */
export function EffectFramesCard({ effect, seq }: { effect: ActEffect; seq: number }) {
  return (
    <Card
      title="Before and after"
      testId="effect-frames"
      right={<Confidence score={effect.confidence.score} reason={effect.confidence.reason_code} compact />}
    >
      <div className="frame-pair">
        <OutlinedFrame
          image={effect.before}
          alt={`Step ${seq} before the act`}
          caption="Before"
          boxes={boxes(effect, 'before')}
          testId="frame-before"
        />
        <OutlinedFrame
          image={effect.after}
          alt={`Step ${seq} after the act`}
          caption={effect.after ? 'After' : 'After · no frame taken'}
          boxes={boxes(effect, 'after')}
          testId="frame-after"
        />
      </div>
      <RegionLegend kinds={legendKinds(effect)} />
    </Card>
  );
}

/** "What changed": the effect records, the timings after the input and the elements involved. */
export function WhatChangedCard({ effect }: { effect: ActEffect }) {
  const outcome = outcomeText(effect.outcome);
  return (
    <Card title="What changed" testId="what-changed">
      <div className="effect-head" style={{ marginBottom: 12 }}>
        <strong style={{ fontWeight: 500 }}>{effect.summary}</strong>
        {outcome && <span className="badge neutral">{outcome}</span>}
        <span className="meta">{settleText(effect.settle)}</span>
        <StepLeadBadges effect={effect} />
      </div>
      <div className="changed-grid">
        <section className="changed-section">
          <h3>Effects</h3>
          <ul className="changed-list" data-testid="effect-records">
            {effect.records.map((r) => (
              <li key={`${r.kind}:${r.summary}`}>{r.summary}</li>
            ))}
            {!effect.records.length && <li className="muted">Nothing recorded.</li>}
          </ul>
        </section>
        <section className="changed-section">
          <h3>Timings</h3>
          <ul className="changed-list" data-testid="effect-timings">
            {effectTimings(effect).map((t) => (
              <li key={t.label} className="timing-row">
                <span>{t.label}</span>
                <span className="v" title={t.note}>
                  {t.value}
                  {t.note && <span className="sr-only"> ({t.note})</span>}
                </span>
              </li>
            ))}
          </ul>
        </section>
        <section className="changed-section">
          <h3>Elements involved</h3>
          <ul className="changed-list" data-testid="effect-elements">
            {effect.elements.map((e) => (
              <li key={`${e.element_id}-${e.role}`}>
                {e.label} <span className="muted">· {e.role === 'target' ? 'acted on' : e.role}</span>
              </li>
            ))}
            {!effect.elements.length && <li className="muted">None identified.</li>}
          </ul>
        </section>
      </div>
    </Card>
  );
}
