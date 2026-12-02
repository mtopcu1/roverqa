// The budget preflight on the Launch sheet (docs/reference/infra-errors.md#budget-preflight): the balance of each vision
// endpoint the run would use, checked when the sheet opens. Below an endpoint's minimum it warns; at or below zero, or
// with a refused key, control refuses the run, and the sheet says so before Launch is pressed.
import type { BudgetCheck } from '@roverqa/shared';
import { useEffect } from 'react';
import { useM } from '../../data/hooks.js';

const usd = (n: number | null) => (n === null ? '' : ` ($${n.toFixed(2)})`);

/** The checks worth a line: warnings and failures. `unknown` (no balance offered) and `ok` say nothing. */
export function budgetLines(checks: readonly BudgetCheck[]): { tone: 'warn' | 'danger'; text: string }[] {
  return checks
    .filter((c) => c.status === 'warn' || c.status === 'fail')
    .map((c) => ({
      tone: c.status === 'fail' ? 'danger' : 'warn',
      text:
        c.status === 'fail'
          ? `${c.endpoint_name}: ${c.detail}${usd(c.balance_usd)}. Control refuses the run until this is fixed.`
          : `${c.endpoint_name}: ${c.detail}. The run can start, but may stop when the credits run out.`,
    }));
}

/** Runs the preflight once per project and shows what it found; nothing while all is well. */
export function BudgetNotice({ projectId }: { projectId: string | null }) {
  const preflight = useM('preflightRun');
  const { mutate } = preflight;
  useEffect(() => {
    if (projectId) mutate({ params: { project_id: projectId } });
  }, [projectId, mutate]);
  const lines = budgetLines(preflight.data?.checks ?? []);
  if (!lines.length) return null;
  return (
    <div data-testid="launch-budget">
      {lines.map((l) => (
        <div key={l.text} className={`notice ${l.tone}`} role="status">
          {l.text}
        </div>
      ))}
    </div>
  );
}
