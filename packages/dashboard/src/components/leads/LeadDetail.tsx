// One group of the Leads inbox in full: where it is (status path), the measured value against the limit, expected and
// observed, its observations, the evidence frames, confidence, layer and element; and what a user can do with it:
// send the newest observation to verification, dismiss them all (a warning's dismissal is told to the engine), or turn
// the rule off for the project (ruleset leads; only once control has the ruleset setting).
import type { Lead, LeadGroup, LeadInbox, WarningDismissal } from '@roverqa/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { relTime } from '../../data/format.js';
import { useM, useNow } from '../../data/hooks.js';
import { actionText, elementText, groupActions, LAYER_HINT, LAYER_LABEL, newestItem, screenText } from '../../data/leads-view.js';
import { Badge, BlobImg, Card, ErrorNote } from '../ui.js';
import { Confidence } from './Confidence.js';
import { Measured } from './Measured.js';
import { StatusPath } from './StatusPath.js';
import { Toggle } from './Toggle.js';

const MATCH: Record<string, string> = {
  same_element_same_state: 'the same element in the same state',
  same_element_other_state: 'the same element in another state',
  same_kind_elsewhere: 'the same kind of element elsewhere',
  similar_meaning: 'an element with a similar meaning',
};

export function LeadDetail({
  group,
  projectId,
  disableRule,
}: {
  group: LeadGroup;
  projectId: string;
  disableRule: LeadInbox['disable_rule'];
}) {
  const now = useNow(30_000);
  const act = useM('leadAction');
  const [error, setError] = useState<unknown>(null);
  const newest = newestItem(group);
  const can = groupActions(group);
  const run = (action: 'promote' | 'dismiss', ids: string[]) => {
    setError(null);
    act.mutate({ params: { project_id: projectId }, body: { action, lead_ids: ids } }, { onError: setError });
  };
  // A group has an observation at least (the contract says so); nothing to show otherwise.
  if (!newest) return null;
  const l = newest.lead;
  const all = group.items.map((i) => i.lead_id);
  return (
    <Card className="lead-detail" testId="lead-detail" title={group.title} right={<SeverityBadge s={group.severity} />}>
      <StatusPath status={group.status} />
      <p className="muted lead-context">
        {screenText(l)} · {actionText(l)} · {relTime(group.last_raised_at, now)}
      </p>
      <Measured lead={l} />
      <div className="two-col lead-compare">
        <section aria-label="Expected">
          <h3 className="lead-label">Expected</h3>
          <p>{l.expected.effect}</p>
          {historyText(l) && (
            <p className="muted" data-testid="lead-history">
              {historyText(l)}
            </p>
          )}
        </section>
        <section aria-label="Observed">
          <h3 className="lead-label">Observed</h3>
          <p>{l.observed.effect}</p>
        </section>
      </div>
      <LeadFacts lead={l} />
      <h3 className="lead-label">Evidence</h3>
      <div className="lead-frames">
        <Frame label="Before the action" image={l.evidence.before} />
        <Frame label="After the action" image={l.evidence.after} />
        {l.evidence.frames.map((f, i) => (
          <Frame key={f.sha256} label={`Frame ${i + 1}`} image={f} />
        ))}
      </div>
      <Observations group={group} now={now} />
      {newest.note && <div className="notice warn">{newest.note}</div>}
      {group.status === 'dismissed' && newest.dismissal && (
        <Dismissal d={newest.dismissal} busy={act.isPending} retry={() => run('dismiss', all)} now={now} />
      )}
      {error ? <ErrorNote error={error} /> : null}
      <div className="row lead-actions">
        {can.verify && (
          <button
            type="button"
            className="btn primary sm"
            disabled={act.isPending}
            onClick={() => run('promote', [newest.lead_id])}
            data-testid="lead-verify"
          >
            Send to verification
          </button>
        )}
        {can.dismiss && (
          <button type="button" className="btn sm" disabled={act.isPending} onClick={() => run('dismiss', all)} data-testid="lead-dismiss">
            Dismiss{group.observations > 1 ? ` all ${group.observations}` : ''}
          </button>
        )}
        {!can.verify && !can.dismiss && newest.finding_id && (
          <span className="muted" data-testid="lead-finding">
            In Findings · <Link to={`/findings/${newest.finding_id}`}>Open the finding</Link>
          </span>
        )}
      </div>
      {l.oracle.layer === 'ruleset' && (
        // The ruleset setting isn't in control yet: the switch shows, off, with the reason. Once `available`, it calls
        // the setting's route.
        <Toggle
          label="Disable this rule for the project"
          checked={false}
          disabled={!disableRule.available}
          hint={disableRule.available ? 'Leads from this rule stop for the whole project.' : disableRule.reason}
          testId="disable-rule"
        />
      )}
    </Card>
  );
}

function LeadFacts({ lead: l }: { lead: Lead }) {
  return (
    <dl className="lead-facts">
      <div>
        <dt>Layer</dt>
        <dd>
          {LAYER_LABEL[l.oracle.layer]} <span className="muted">· {LAYER_HINT[l.oracle.layer]}</span>
          {l.oracle.layer === 'ruleset' && (
            <>
              {' '}
              <code>{l.oracle.rule_id}</code>
            </>
          )}
        </dd>
      </div>
      {l.oracle.layer === 'intuition' && (
        <div>
          <dt>Question</dt>
          <dd>{l.oracle.question}</dd>
        </div>
      )}
      <div>
        <dt>Element</dt>
        <dd className="wrap-anywhere">{elementText(l)}</dd>
      </div>
      <div>
        <dt>Confidence</dt>
        <dd>
          <Confidence score={l.confidence.score} reason={l.confidence.reason_code} />
        </dd>
      </div>
    </dl>
  );
}

function Observations({ group, now }: { group: LeadGroup; now: number }) {
  return (
    <>
      <h3 className="lead-label">
        Observations <span className="muted">({group.observations})</span>
      </h3>
      <ul className="lead-observations" data-testid="lead-observations">
        {group.items.map((it) => (
          <li key={it.lead_id}>
            <span>{relTime(it.lead.raised_at, now)}</span>
            <span className="muted wrap-anywhere">
              {screenText(it.lead)} · confidence {Math.round(it.lead.confidence.score * 100)}%
            </span>
            {it.finding_id && <Link to={`/findings/${it.finding_id}`}>Open the finding</Link>}
          </li>
        ))}
      </ul>
    </>
  );
}

function SeverityBadge({ s }: { s: LeadGroup['severity'] }) {
  if (!s) return null;
  return <Badge tone={s === 'S1' ? 'danger' : s === 'S2' ? 'warn' : 'info'}>{s}</Badge>;
}

/** Whether the engine has the dismissal: a quiet line once it does, the error and a retry until then. */
function Dismissal({ d, busy, retry, now }: { d: WarningDismissal; busy: boolean; retry: () => void; now: number }) {
  if (d.state === 'sent')
    return (
      <p className="muted" data-testid="lead-dismissal">
        The engine has the dismissal: it won't verify this lead.
      </p>
    );
  const tried = d.last_tried_at ? `, last tried ${relTime(d.last_tried_at, now)}` : '';
  return (
    <div className="notice warn" data-testid="lead-dismissal">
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
    <figure className="lead-frame">
      <BlobImg image={image} alt={label} className="lead-shot" />
      <figcaption className="muted">{image ? label : `${label}: no frame`}</figcaption>
    </figure>
  );
}

/** "Seen 9 times before; it did this 9 of 9 times (the same element in the same state)". */
function historyText(l: Lead): string {
  if (l.oracle.layer !== 'app_vs_itself') return '';
  const { seen, agreeing } = l.oracle.history;
  const match = MATCH[l.oracle.match_level] ?? l.oracle.match_level;
  return `Seen ${seen} ${seen === 1 ? 'time' : 'times'} before; it did this ${agreeing} of ${seen} times (${match}).`;
}
