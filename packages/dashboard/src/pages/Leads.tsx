// Leads: one inbox for what the engine raised, from all three oracle layers (a written rule broken, the app acting
// unlike itself, a judgement). Chips filter by layer and by status, a select sorts; leads about the same thing are one
// row with an observation count. The selected row (`?lead=`) opens beside the list (below it on narrow screens). Leads
// never go into Findings: sending one to verification makes a finding, which Findings shows from then on. The view
// "As sent" (`?view=sent`) lists the leads as their checker sent them, the held ones included (SentLeads.tsx).
import {
  LEAD_INBOX_STATUSES,
  LEAD_SORTS,
  type LeadGroup,
  type LeadInboxStatus,
  type LeadSort,
  ORACLE_LAYERS,
  type OracleLayer,
} from '@roverqa/shared';
import type { ReactNode } from 'react';
import { Navigate, useLocation, useSearchParams } from 'react-router';
import { LeadDetail } from '../components/leads/LeadDetail.js';
import { SentLeads } from '../components/leads/SentLeads.js';
import { Badge, Card, chipToggle, Empty, PageHead, QueryState } from '../components/ui.js';
import { relTime } from '../data/format.js';
import { useNow, useProjectId, useQ } from '../data/hooks.js';
import { LAYER_LABEL, newestItem, STATUS_LABEL, screenText, warningsRedirect } from '../data/leads-view.js';

const SORT_LABEL: Record<LeadSort, string> = { newest: 'Newest first', severity: 'Most severe first' };

const pick = <T extends string>(all: readonly T[], v: string | null): T | undefined => all.find((x) => x === v);

export function LeadsPage() {
  const projectId = useProjectId();
  const [params, setParams] = useSearchParams();
  const status: LeadInboxStatus = pick(LEAD_INBOX_STATUSES, params.get('status')) ?? 'new';
  const layer: OracleLayer | undefined = pick(ORACLE_LAYERS, params.get('layer'));
  const sort: LeadSort = pick(LEAD_SORTS, params.get('sort')) ?? 'newest';
  const q = useQ(
    'listLeads',
    projectId && params.get('view') !== 'sent' ? { params: { project_id: projectId }, query: { status, layer, sort } } : null,
  );
  const groups = q.data?.groups ?? [];
  // `lead` is a group's key, or one lead's id (from a step's lead badge): the group holding it.
  const wanted = params.get('lead');
  const selected =
    groups.find((g) => g.key === wanted) ?? groups.find((g) => g.items.some((i) => i.lead_id === wanted)) ?? groups[0] ?? null;
  const set = (key: string, value: string | null, keep = false) => {
    const next = new URLSearchParams(params);
    if (value === null) next.delete(key);
    else next.set(key, value);
    if (!keep) next.delete('lead');
    setParams(next);
  };
  const sent = params.get('view') === 'sent';
  const views = <ViewChips sent={sent} onView={(v) => set('view', v)} />;
  if (sent) return <SentView projectId={projectId} views={views} />;
  return (
    <>
      <PageHead
        title="Leads"
        sub="What the engine noticed, from every layer. Send a lead to verification to make it a finding, or dismiss it."
      />
      <div className="lead-filters">
        {views}
        <fieldset className="chips" data-testid="layer-chips">
          <legend className="sr-only">Layer</legend>
          <button type="button" {...chipToggle(!layer)} onClick={() => set('layer', null)}>
            All layers
          </button>
          {ORACLE_LAYERS.map((l) => (
            <button type="button" key={l} {...chipToggle(layer === l)} onClick={() => set('layer', l)}>
              {LAYER_LABEL[l]} <span className="chip-count">{q.data?.counts.layer[l] ?? ''}</span>
            </button>
          ))}
        </fieldset>
        <fieldset className="chips" data-testid="status-chips">
          <legend className="sr-only">Status</legend>
          {LEAD_INBOX_STATUSES.map((s) => (
            <button type="button" key={s} {...chipToggle(status === s)} onClick={() => set('status', s === 'new' ? null : s)}>
              {STATUS_LABEL[s]} <span className="chip-count">{q.data?.counts.status[s] ?? ''}</span>
            </button>
          ))}
        </fieldset>
        <label className="lead-sort">
          <span className="muted">Sort</span>
          <select className="select" value={sort} onChange={(e) => set('sort', e.target.value === 'newest' ? null : e.target.value, true)}>
            {LEAD_SORTS.map((s) => (
              <option key={s} value={s}>
                {SORT_LABEL[s]}
              </option>
            ))}
          </select>
        </label>
      </div>
      <QueryState q={q} what="leads">
        {q.data && !groups.length ? (
          <Card testId="leads-empty">
            <Empty>
              {status === 'new'
                ? 'No new leads. A lead shows up here when the engine sees a rule broken, the app acting unlike itself, or something that looks wrong.'
                : `No leads ${STATUS_LABEL[status].toLowerCase()}${layer ? ` in ${LAYER_LABEL[layer]}` : ''}.`}
            </Empty>
          </Card>
        ) : (
          <div className="leads-grid">
            <Card className="lead-list" testId="lead-list">
              {groups.map((g) => (
                <LeadRow key={g.key} group={g} selected={g.key === selected?.key} onSelect={() => set('lead', g.key, true)} />
              ))}
            </Card>
            {selected && projectId && q.data && (
              <LeadDetail key={selected.key} group={selected} projectId={projectId} disableRule={q.data.disable_rule} />
            )}
          </div>
        )}
      </QueryState>
    </>
  );
}

/** Inbox (the leads grouped, to act on) or As sent (every lead as its checker sent it). */
function ViewChips({ sent, onView }: { sent: boolean; onView: (view: string | null) => void }) {
  return (
    <fieldset className="chips" data-testid="view-chips">
      <legend className="sr-only">View</legend>
      <button type="button" {...chipToggle(!sent)} onClick={() => onView(null)}>
        Inbox
      </button>
      <button type="button" {...chipToggle(sent)} onClick={() => onView('sent')}>
        As sent
      </button>
    </fieldset>
  );
}

function SentView({ projectId, views }: { projectId: string | null; views: ReactNode }) {
  return (
    <>
      <PageHead title="Leads" sub="Every lead as its checker sent it: warnings, what its check said, and where else it was seen." />
      <div className="lead-filters">{views}</div>
      <SentLeads projectId={projectId} />
    </>
  );
}

function LeadRow({ group: g, selected, onSelect }: { group: LeadGroup; selected: boolean; onSelect: () => void }) {
  const now = useNow(30_000);
  const lead = newestItem(g)?.lead;
  return (
    <button
      type="button"
      className={`finding-row lead-row ${selected ? 'selected' : ''}`}
      aria-current={selected ? 'true' : undefined}
      onClick={onSelect}
      data-testid="lead-row"
      data-layer={g.layer}
    >
      <span className="row-badges">
        <Badge tone="neutral">{LAYER_LABEL[g.layer]}</Badge>
        {g.severity && <Badge tone={g.severity === 'S1' ? 'danger' : g.severity === 'S2' ? 'warn' : 'info'}>{g.severity}</Badge>}
        {g.observations > 1 && (
          <span className="lead-count" data-testid="lead-observations-count">
            ×{g.observations} observations
          </span>
        )}
      </span>
      <span className="wrap-anywhere">{g.title}</span>
      <span className="meta">
        {lead ? screenText(lead) : ''} · {relTime(g.last_raised_at, now)}
      </span>
    </button>
  );
}

/** `/warnings` (Unusual behaviour) is Leads now: open → New, filed → At verification, dismissed → Dismissed. */
export function WarningsRedirect() {
  return <Navigate to={warningsRedirect(useLocation().search)} replace />;
}
