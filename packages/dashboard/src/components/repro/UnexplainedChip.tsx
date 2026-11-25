// The findings page's own filter for unexplained findings (no shorter path reproduced): the cases to look at by
// hand, and the signal for which metadata Rover should start recording.
import type { Finding } from '@roverqa/shared';
import { countUnexplained } from './model.js';
import { AlertIcon } from './ReproBadge.js';
import './repro.css';

export function UnexplainedChip({
  findings,
  active,
  onSelect,
}: {
  findings: readonly Pick<Finding, 'repro_analysis'>[];
  active: boolean;
  onSelect: () => void;
}) {
  const n = countUnexplained(findings);
  return (
    <button
      type="button"
      className={`chip unexplained-chip ${active ? 'active' : ''} ${n ? 'has' : ''}`}
      aria-pressed={active}
      title="Cause not found: no shorter path reproduced, the full path is shown"
      onClick={onSelect}
      data-testid="unexplained-chip"
    >
      <AlertIcon />
      Unexplained {n}
    </button>
  );
}
