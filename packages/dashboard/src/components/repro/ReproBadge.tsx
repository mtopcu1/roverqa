// Repro layer badge (docs/findings.md#shortest-repro-path): calm for Direct and Recorded cause, violet for Inferred
// cause with the winning hypothesis, the strongest look (warn + icon) for Unexplained. Used in the findings list, on
// the finding page and in the map's Flows lanes.
import type { Finding } from '@roverqa/shared';
import { reproBadge } from './model.js';
import './repro.css';

export const AlertIcon = ({ size = 12 }: { size?: number }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={2.2}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    <path d="M12 3 2 20h20L12 3z" />
    <path d="M12 10v4" />
    <path d="M12 17.5v.01" />
  </svg>
);

/**
 * The finding's repro state as a badge. `line` shows the winning hypothesis under an Inferred cause badge
 * (finding page and lists); `compact` drops it into the tooltip.
 */
export function ReproBadge({ finding, compact = false }: { finding: Pick<Finding, 'status' | 'repro_analysis'>; compact?: boolean }) {
  const b = reproBadge(finding);
  if (!b) return null;
  const title = b.line ? `${b.title}. ${b.line}` : b.title;
  return (
    <span className={`repro-badge-wrap ${compact ? 'compact' : ''}`} data-testid="repro-badge" data-layer={b.key}>
      <span className={`badge ${b.tone} repro-badge ${b.strong ? 'strong' : ''} ${b.key}`} title={title}>
        {b.strong && <AlertIcon />}
        {b.label}
      </span>
      {b.line && !compact && (
        <span className={`repro-cause-line ${b.key}`} data-testid="repro-cause-line">
          {b.line}
        </span>
      )}
      {b.line && compact && <span className="sr-only">: {b.line}</span>}
    </span>
  );
}
