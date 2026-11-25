// Repro layer badge (docs/findings.md#shortest-repro-path): the winning layer in its theme colour, a verified ✓ or
// "likely" mark, "flaky" for a partial result, and for the inferred layer the one-line cause next to it.
import type { ReproBadge as Badge } from '../../data/derive.js';

export function ReproBadge({ badge, cause = true }: { badge: Badge | null; cause?: boolean }) {
  if (!badge) return null;
  const layer = badge.state !== 'analysing' && badge.state !== 'not_analysed' && badge.state !== 'unexplained';
  const mark = layer ? (badge.flaky ? 'flaky' : badge.verified ? '✓ verified' : 'likely') : null;
  return (
    <span className="repro-badge" data-testid="repro-badge" data-layer={badge.state}>
      <span className={`badge ${badge.tone}`}>
        {badge.label}
        {mark && <span className={`repro-mark ${badge.flaky ? 'flaky' : badge.verified ? 'verified' : 'likely'}`}>{mark}</span>}
      </span>
      {cause && badge.state === 'inferred' && badge.cause && (
        <span className="repro-cause c-violet" data-testid="repro-cause">
          {badge.cause}
        </span>
      )}
    </span>
  );
}
