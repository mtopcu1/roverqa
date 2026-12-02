// Confidence (design component): how sure the engine is about a lead, as five pips, a word and the score, with the
// engine's reason underneath. `compact` is the chip for list rows: pips and the score, the word and reason on hover.
import { confidenceLevel, reasonText } from '../../data/leads-view.js';

const LEVEL_CLASS = { High: 'conf-high', Medium: 'conf-medium', Low: 'conf-low' } as const;
const PIPS = ['p1', 'p2', 'p3', 'p4', 'p5'] as const;

export function Confidence({ score, reason, compact = false }: { score: number; reason?: string | null; compact?: boolean }) {
  const level = confidenceLevel(score);
  const on = Math.max(1, Math.round(score * PIPS.length));
  const pct = Math.round(score * 100);
  const why = reason ? reasonText(reason) : null;
  return (
    <span
      className={`confidence ${LEVEL_CLASS[level]}${compact ? ' compact' : ''}`}
      data-testid="confidence"
      title={compact ? `${level} confidence (${pct}%)${why ? ` · ${why}` : ''}` : undefined}
    >
      <span className="confidence-pips" aria-hidden="true">
        {PIPS.map((k, i) => (
          <span key={k} className={`confidence-pip${i < on ? ' on' : ''}`} />
        ))}
      </span>
      {compact ? (
        <span className="confidence-text">
          <span className="sr-only">{level} confidence </span>
          {pct}%
        </span>
      ) : (
        <span className="confidence-text">
          {level} <span className="muted">({pct}%)</span>
        </span>
      )}
      {!compact && why && <span className="confidence-reason muted">{why}</span>}
    </span>
  );
}
