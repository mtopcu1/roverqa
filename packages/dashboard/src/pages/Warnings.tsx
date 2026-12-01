// Unusual behaviour: the engine's warnings for the project. The app did something other than it usually does after the
// same action; each card shows what it usually does (and how often it did), what it did this time, and the frames
// before and after. "File it" sends the warning into verification like a suspect; "Dismiss" hides it and tells the
// engine, and a dismissed card says whether the engine has it yet.
import type { Lead, Warning, WarningDismissal, WarningStatus } from '@roverqa/shared';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Badge, BlobImg, Card, chipToggle, Empty, ErrorNote, PageHead, QueryState } from '../components/ui.js';
import { relTime } from '../data/format.js';
import { useM, useNow, useProjectId, useQ } from '../data/hooks.js';

const TABS: [WarningStatus, string][] = [
  ['open', 'Open'],
  ['promoted', 'Filed'],
  ['dismissed', 'Dismissed'],
];

const MATCH: Record<string, string> = {
  same_element_same_state: 'the same element in the same state',
  same_element_other_state: 'the same element in another state',
  same_kind_elsewhere: 'the same kind of element elsewhere',
  similar_meaning: 'an element with a similar meaning',
};

export function WarningsPage() {
  const projectId = useProjectId();
  const [params, setParams] = useSearchParams();
  const status: WarningStatus = TABS.find(([s]) => s === params.get('status'))?.[0] ?? 'open';
  const q = useQ('listWarnings', projectId ? { params: { project_id: projectId }, query: { status } } : null);
  const items = q.data?.items ?? [];
  return (
    <>
      <PageHead
        title="Unusual behaviour"
        sub="The app did something other than it usually does after the same action. File a warning to verify it like a suspect."
      />
      <div className="chips warnings-tabs">
        {TABS.map(([s, label]) => (
          <button type="button" key={s} {...chipToggle(status === s)} onClick={() => setParams(s === 'open' ? {} : { status: s })}>
            {label}
          </button>
        ))}
      </div>
      <QueryState q={q} what="warnings">
        {q.data && !items.length && (
          <Card testId="warnings-empty">
            <Empty>
              {status === 'open'
                ? 'No unusual behaviour. A warning shows up here when the engine sees the app act differently than it did before.'
                : `No ${status === 'promoted' ? 'filed' : 'dismissed'} warnings.`}
            </Empty>
          </Card>
        )}
        <div className="stack">
          {items.map((w) => (
            <WarningCard key={w.lead_id} w={w} />
          ))}
        </div>
      </QueryState>
    </>
  );
}

function WarningCard({ w }: { w: Warning }) {
  const now = useNow(30_000);
  const act = useM('warningAction');
  const [error, setError] = useState<unknown>(null);
  const run = (action: 'file' | 'dismiss') => {
    setError(null);
    act.mutate({ params: { project_id: w.project_id, lead_id: w.lead_id }, body: { action } }, { onError: setError });
  };
  const l = w.lead;
  return (
    <Card
      className="warning-card"
      testId="warning"
      title={l.observed.effect}
      right={l.severity ? <Badge tone={l.severity === 'S1' ? 'danger' : l.severity === 'S2' ? 'warn' : 'info'}>{l.severity}</Badge> : null}
    >
      <p className="muted warning-context">
        {l.before.screen_name ?? 'Unknown screen'}
        {l.before.overlay ? ` (${l.before.overlay})` : ''} · {actionText(l)} · {relTime(l.raised_at, now)}
      </p>
      <div className="two-col warning-compare">
        <section aria-label="Expected">
          <h3 className="warning-label">Expected</h3>
          <p>{l.expected.effect}</p>
          <p className="muted" data-testid="warning-history">
            {historyText(l)}
          </p>
        </section>
        <section aria-label="Observed">
          <h3 className="warning-label">Observed</h3>
          <p>{l.observed.effect}</p>
          {measured(l) && <p className="muted">{measured(l)}</p>}
        </section>
      </div>
      <div className="two-col warning-frames">
        <Frame label="Before" image={l.evidence.before} />
        <Frame label="After" image={l.evidence.after} />
      </div>
      {error ? <ErrorNote error={error} /> : null}
      {w.note && <div className="notice warn">{w.note}</div>}
      {w.status === 'dismissed' && w.dismissal && <Dismissal d={w.dismissal} busy={act.isPending} retry={() => run('dismiss')} now={now} />}
      <div className="row warning-actions">
        {w.status === 'promoted' ? (
          <span className="muted" data-testid="warning-filed">
            Filed: in verification
            {w.finding_id && (
              <>
                {' · '}
                <Link to={`/findings/${w.finding_id}`}>Open the finding</Link>
              </>
            )}
          </span>
        ) : (
          <>
            <button type="button" className="btn primary sm" disabled={act.isPending} onClick={() => run('file')}>
              File it
            </button>
            {w.status !== 'dismissed' && (
              <button type="button" className="btn sm" disabled={act.isPending} onClick={() => run('dismiss')}>
                Dismiss
              </button>
            )}
          </>
        )}
      </div>
    </Card>
  );
}

/** Whether the engine has the dismissal: a quiet line once it does, the error and a retry until then. */
function Dismissal({ d, busy, retry, now }: { d: WarningDismissal; busy: boolean; retry: () => void; now: number }) {
  if (d.state === 'sent')
    return (
      <p className="muted" data-testid="warning-dismissal">
        The engine has the dismissal: it won't verify this warning.
      </p>
    );
  const tried = d.last_tried_at ? `, last tried ${relTime(d.last_tried_at, now)}` : '';
  return (
    <div className="notice warn" data-testid="warning-dismissal">
      <p>
        {d.state === 'pending'
          ? 'Dismissed here, not sent to the engine yet'
          : `Dismissed here, but the engine didn't take it (${d.attempts} ${d.attempts === 1 ? 'try' : 'tries'}${tried})`}
        {d.error ? `: ${d.error}` : ''}. Control tries again on its own.
      </p>
      <button type="button" className="btn sm" disabled={busy} onClick={retry}>
        Try again now
      </button>
    </div>
  );
}

function Frame({ label, image }: { label: string; image: Lead['evidence']['after'] }) {
  return (
    <figure className="warning-frame">
      <BlobImg image={image} alt={`${label} the action`} className="warning-shot" />
      <figcaption className="muted">{image ? `${label} the action` : `${label}: no frame`}</figcaption>
    </figure>
  );
}

function actionText(l: Lead): string {
  return l.action.instruction ?? `${l.action.kind}${l.action.target ? ` ${l.action.target}` : ''}`;
}

/** "Seen 9 times before; it did this 9 of 9 times (the same element in the same state)". */
function historyText(l: Lead): string {
  if (l.oracle.layer !== 'app_vs_itself') return '';
  const { seen, agreeing } = l.oracle.history;
  const match = MATCH[l.oracle.match_level] ?? l.oracle.match_level;
  return `Seen ${seen} ${seen === 1 ? 'time' : 'times'} before; it did this ${agreeing} of ${seen} times (${match}).`;
}

function measured(l: Lead): string | null {
  const m = l.observed.measurement;
  if (m.value === null) return null;
  return `${m.metric.replace(/_/g, ' ')}: ${String(m.value)}${m.unit ? ` ${m.unit}` : ''}`;
}
