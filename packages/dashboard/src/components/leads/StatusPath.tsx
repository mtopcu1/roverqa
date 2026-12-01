// Where a lead is on its way: New → At verification → Confirmed (or Not confirmed), or New → Dismissed.
import type { LeadInboxStatus } from '@roverqa/shared';
import { statusPath } from '../../data/leads-view.js';

export function StatusPath({ status }: { status: LeadInboxStatus }) {
  return (
    <ol className="status-path" aria-label="Status" data-testid="status-path">
      {statusPath(status).map((s) => (
        <li key={s.key} className={`status-step ${s.state} ${s.key}`} aria-current={s.state === 'current' ? 'step' : undefined}>
          <span className="status-dot" aria-hidden="true" />
          {s.label}
        </li>
      ))}
    </ol>
  );
}
