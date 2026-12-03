// Leads as their checker sent them (Leads, view "As sent"): every lead, whether it passed the checker's gate or was
// held back (a warning), with what its check said (the reason in plain words when it could not say), who checks it, and
// where else it was seen. Nothing here is grouped or worked out by the dashboard.
import type { SentLead } from '@roverqa/shared';
import { relTime } from '../../data/format.js';
import { useNow, useQ } from '../../data/hooks.js';
import { CHECKER_NAME as CHECKER, checkLine, closedLine, gateLine, unknownWords } from '../../data/unknown-words.js';
import { Badge, Card, Empty, QueryState } from '../ui.js';

const STATUS: Record<SentLead['status'], { label: string; tone: 'neutral' | 'info' | 'danger' | 'warn' }> = {
  open: { label: 'Open', tone: 'neutral' },
  checking: { label: 'Being checked', tone: 'info' },
  reproduced: { label: 'Reproduced', tone: 'danger' },
  not_reproduced: { label: 'Not reproduced', tone: 'neutral' },
  flaky: { label: 'Flaky', tone: 'warn' },
  dismissed: { label: 'Dismissed', tone: 'neutral' },
  closed: { label: 'Closed', tone: 'neutral' },
};

export function SentLeads({ projectId }: { projectId: string | null }) {
  const q = useQ('listSentLeads', projectId ? { params: { project_id: projectId } } : null);
  const leads = [...(q.data?.leads ?? [])].reverse();
  return (
    <QueryState q={q} what="leads">
      {q.data?.waiting.map((w) => (
        <div className="notice warn" role="status" key={w.checker} data-testid="sent-leads-waiting">
          The leads of {CHECKER[w.checker].toLowerCase()} could not be read: {unknownWords(w.unknown)}. The list below is the last one read.
        </div>
      ))}
      {q.data && !leads.length ? (
        <Card testId="sent-leads-empty">
          <Empty>No leads yet. Every lead a checker sends shows up here, also the ones it held back.</Empty>
        </Card>
      ) : (
        <Card className="sent-leads" testId="sent-leads">
          {leads.map((l) => (
            <SentLeadRow key={l.lead_id} lead={l} />
          ))}
        </Card>
      )}
    </QueryState>
  );
}

function SentLeadRow({ lead: l }: { lead: SentLead }) {
  const now = useNow(30_000);
  const gate = gateLine(l.gate);
  const check = checkLine(l);
  const closed = closedLine(l);
  const seen = l.lead.sightings;
  return (
    <div className="sent-lead" data-testid="sent-lead" data-status={l.status}>
      <div className="row-badges">
        <Badge tone={STATUS[l.status].tone}>{STATUS[l.status].label}</Badge>
        {gate && <Badge tone="warn">{gate.badge}</Badge>}
        <span className="meta">
          {CHECKER[l.checker]} · {relTime(l.received_at, now)}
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
    </div>
  );
}
