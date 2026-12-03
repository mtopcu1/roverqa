// The list of the Leads page: every lead as its checker sent it, whether it passed the checker's gate or was held back
// (a warning), with what its check said (the reason in plain words when it could not say), who checks it, where else
// it was seen, its finding once it has one, and the two things a user can ask for: Check and Dismiss. Nothing here is
// grouped or worked out by the dashboard.
import type { SentLead } from '@roverqa/shared';
import { useEffect, useRef } from 'react';
import { Link } from 'react-router';
import { relTime } from '../../data/format.js';
import { useM, useNow, useQ } from '../../data/hooks.js';
import { type LeadFilter, leadActions, ORACLE_LABEL, shownLeads } from '../../data/leads-view.js';
import { CHECKER_NAME as CHECKER, checkLine, closedLine, gateLine, unknownWords } from '../../data/unknown-words.js';
import { Badge, Card, Empty, ErrorNote, QueryState } from '../ui.js';

const STATUS: Record<SentLead['status'], { label: string; tone: 'neutral' | 'info' | 'danger' | 'warn' }> = {
  open: { label: 'Open', tone: 'neutral' },
  checking: { label: 'Being checked', tone: 'info' },
  reproduced: { label: 'Reproduced', tone: 'danger' },
  not_reproduced: { label: 'Not reproduced', tone: 'neutral' },
  flaky: { label: 'Flaky', tone: 'warn' },
  dismissed: { label: 'Dismissed', tone: 'neutral' },
  closed: { label: 'Closed', tone: 'neutral' },
};

const EMPTY: Record<LeadFilter, string> = {
  all: 'No leads yet. Every lead a checker sends shows up here, also the ones it held back.',
  open: 'No open leads. A lead is open until it is checked, dismissed or closed.',
  warnings: 'No warnings. A warning is a lead its checker held back.',
};

export function SentLeads({ projectId, filter, selected }: { projectId: string | null; filter: LeadFilter; selected: string | null }) {
  const q = useQ('listLeads', projectId ? { params: { project_id: projectId } } : null);
  const leads = shownLeads(q.data?.leads ?? [], filter).reverse();
  return (
    <QueryState q={q} what="leads">
      {q.data?.waiting.map((w) => (
        <div className="notice warn" role="status" key={w.checker} data-testid="sent-leads-waiting">
          The leads of {CHECKER[w.checker].toLowerCase()} could not be read: {unknownWords(w.unknown)}. The list below is the last one read.
        </div>
      ))}
      {q.data && !leads.length ? (
        <Card testId="sent-leads-empty">
          <Empty>{EMPTY[filter]}</Empty>
        </Card>
      ) : (
        <Card className="sent-leads" testId="sent-leads">
          {leads.map((l) => (
            <SentLeadRow key={l.lead_id} lead={l} projectId={projectId} selected={l.lead_id === selected} />
          ))}
        </Card>
      )}
    </QueryState>
  );
}

function SentLeadRow({ lead: l, projectId, selected }: { lead: SentLead; projectId: string | null; selected: boolean }) {
  const now = useNow(30_000);
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected) row.current?.scrollIntoView?.({ block: 'nearest' });
  }, [selected]);
  const gate = gateLine(l.gate);
  const check = checkLine(l);
  const closed = closedLine(l);
  const seen = l.lead.sightings;
  return (
    <div
      ref={row}
      className={`sent-lead${selected ? ' selected' : ''}`}
      aria-current={selected ? 'true' : undefined}
      data-testid="sent-lead"
      data-status={l.status}
    >
      <div className="row-badges">
        <Badge tone={STATUS[l.status].tone}>{STATUS[l.status].label}</Badge>
        {gate && <Badge tone="warn">{gate.badge}</Badge>}
        {l.read_only && (
          <span className="badge neutral" data-testid="lead-from-before">
            From before
          </span>
        )}
        <span className="meta">
          {ORACLE_LABEL[l.lead.oracle]} · {CHECKER[l.checker]} · {relTime(l.received_at, now)}
        </span>
      </div>
      <div className="wrap-anywhere">{l.lead.observed.text}</div>
      <div className="meta wrap-anywhere">Expected: {l.lead.expectation.text}</div>
      {gate && (
        <div className="secondary wrap-anywhere" data-testid="sent-lead-gate">
          {gate.text}
        </div>
      )}
      {check && (
        <div className="secondary wrap-anywhere" data-testid="sent-lead-check">
          {check}
        </div>
      )}
      {closed && (
        <div className="secondary wrap-anywhere" data-testid="sent-lead-closed">
          {closed}
        </div>
      )}
      {l.read_only && (
        <div className="meta wrap-anywhere" data-testid="lead-read-only">
          Stored before leads were kept as sent. It is kept read only: it is not checked again and cannot be dismissed.
        </div>
      )}
      {seen.length > 0 && (
        <details className="sent-lead-sightings" data-testid="sent-lead-sightings">
          <summary>
            Seen again {seen.length} {seen.length === 1 ? 'time' : 'times'}
          </summary>
          <ul>
            {seen.map((s) => (
              <li key={`${s.input_id}:${s.state_id}`} className="mono wrap-anywhere">
                input {s.input_id} · state {s.state_id}
              </li>
            ))}
          </ul>
        </details>
      )}
      <LeadActions lead={l} projectId={projectId} />
    </div>
  );
}

/** The finding of the lead, and Check lead and Dismiss where they apply. A request control refused says why, in place. */
function LeadActions({ lead: l, projectId }: { lead: SentLead; projectId: string | null }) {
  const act = useM('leadAction');
  const can = leadActions(l);
  if (!l.finding_id && !can.check && !can.dismiss) return null;
  const run = (action: 'check' | 'dismiss') => {
    if (projectId) act.mutate({ params: { project_id: projectId }, body: { action, lead_ids: [l.lead_id] } });
  };
  return (
    <>
      <div className="row sent-lead-actions">
        {can.check && (
          <button type="button" className="btn primary sm" disabled={act.isPending} onClick={() => run('check')} data-testid="lead-check">
            Check lead
          </button>
        )}
        {can.dismiss && (
          <button type="button" className="btn sm" disabled={act.isPending} onClick={() => run('dismiss')} data-testid="lead-dismiss">
            Dismiss
          </button>
        )}
        {l.finding_id && (
          <Link className="wrap-anywhere" to={`/findings/${l.finding_id}`} data-testid="lead-finding">
            Open its finding
          </Link>
        )}
      </div>
      <ErrorNote error={act.error} />
    </>
  );
}
