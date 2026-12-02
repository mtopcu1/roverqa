// A run whose queue is held after a budget or auth refusal (docs/reference/infra-errors.md#circuit-breaker): what
// refused, since when, what the last automatic preflight found, and the Resume button. Shown on the Overview and on the
// run's replay page.
import { infraErrorLine, type Run } from '@roverqa/shared';
import { relTime } from '../data/format.js';
import { useM, useNow } from '../data/hooks.js';
import { ErrorNote } from './ui.js';

/** What to do about the refusal, by kind: a budget refusal can lift by itself, an auth one needs a new key. */
function holdHint(hold: NonNullable<Run['queue_hold']>): string {
  const e = hold.infra_error;
  if (e.kind === 'budget')
    return e.service === 'brain'
      ? 'It resumes by itself when the usage limit resets, or press Resume.'
      : 'Top up the provider account: it resumes by itself once a preflight finds a balance, or press Resume.';
  return e.service === 'brain'
    ? 'Save a working Claude token in Settings → Secrets, then press Resume.'
    : "Fix the endpoint's API key in Settings → Secrets, then press Resume.";
}

export function RunHold({ run }: { run: Run | null | undefined }) {
  const now = useNow(30_000);
  const resume = useM('resumeRun');
  const hold = run?.queue_hold;
  if (!run || !hold) return null;
  return (
    <div className="notice warn" role="alert" data-testid="run-hold" style={{ marginBottom: 16 }}>
      <div>
        <strong>Queue held</strong> since {relTime(hold.since, now)}: {infraErrorLine(hold.infra_error)}. No new job of this run starts
        until it is resumed.
      </div>
      <div className="meta">
        {holdHint(hold)}
        {hold.last_preflight ? ` Last check ${relTime(hold.last_preflight_at, now)}: ${hold.last_preflight}.` : ''}
      </div>
      <div className="row" style={{ gap: 8, marginTop: 8 }}>
        <button
          type="button"
          className="btn sm primary"
          disabled={resume.isPending}
          onClick={() => resume.mutate({ params: { run_id: run.id } })}
          data-testid="run-resume"
        >
          Resume
        </button>
      </div>
      <ErrorNote error={resume.error} />
    </div>
  );
}
