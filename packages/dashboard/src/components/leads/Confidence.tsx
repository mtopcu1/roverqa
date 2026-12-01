// Confidence (design component): how sure the engine is about a lead, as five pips, a word and the score, with the
// engine's reason underneath.
import { confidenceLevel, reasonText } from '../../data/leads-view.js';

const LEVEL_CLASS = { High: 'conf-high', Medium: 'conf-medium', Low: 'conf-low' } as const;
const PIPS = ['p1', 'p2', 'p3', 'p4', 'p5'] as const;

export function Confidence({ score, reason }: { score: number; reason?: string | null }) {
  const level = confidenceLevel(score);
  const on = Math.max(1, Math.round(score * PIPS.length));
  return (
    <div className={`confidence ${LEVEL_CLASS[level]}`} data-testid="confidence">
      <span className="confidence-pips" aria-hidden="true">
        {PIPS.map((k, i) => (
          <span key={k} className={`confidence-pip${i < on ? ' on' : ''}`} />
        ))}
      </span>
      <span className="confidence-text">
        {level} <span className="muted">({Math.round(score * 100)}%)</span>
      </span>
      {reason && <span className="confidence-reason muted">{reasonText(reason)}</span>}
    </div>
  );
}
