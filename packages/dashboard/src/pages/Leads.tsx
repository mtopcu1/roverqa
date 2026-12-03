// Leads: every lead as its checker sent it, in one list, newest first. A lead the checker held back is a warning. The
// chips show all leads, the open ones or the warnings (`?show=`); a lead named in the URL (`?lead=`, from a step or an
// element) is marked in the list. Check asks the checker to check a lead, Dismiss sets it aside. A lead is no finding:
// its finding is made when a check of it has a verdict, and the lead links to it from then on.
import { Navigate, useSearchParams } from 'react-router';
import { SentLeads } from '../components/leads/SentLeads.js';
import { chipToggle, PageHead } from '../components/ui.js';
import { useProjectId } from '../data/hooks.js';
import { FILTER_LABEL, LEAD_FILTERS, type LeadFilter, leadFilter, WARNINGS_HREF } from '../data/leads-view.js';

export function LeadsPage() {
  const projectId = useProjectId();
  const [params, setParams] = useSearchParams();
  const filter = leadFilter(params.get('show'));
  const show = (f: LeadFilter) => {
    const next = new URLSearchParams(params);
    if (f === 'all') next.delete('show');
    else next.set('show', f);
    next.delete('lead');
    setParams(next);
  };
  return (
    <>
      <PageHead
        title="Leads"
        sub="Every lead as its checker sent it: warnings, what its check said, and where else it was seen. Check a lead, or dismiss it."
      />
      <div className="lead-filters">
        <fieldset className="chips" data-testid="lead-filters">
          <legend className="sr-only">Show</legend>
          {LEAD_FILTERS.map((f) => (
            <button type="button" key={f} {...chipToggle(filter === f)} onClick={() => show(f)}>
              {FILTER_LABEL[f]}
            </button>
          ))}
        </fieldset>
      </div>
      <SentLeads projectId={projectId} filter={filter} selected={params.get('lead')} />
    </>
  );
}

/** `/warnings` (Unusual behaviour) is Leads now: a warning is a lead its checker held back. */
export function WarningsRedirect() {
  return <Navigate to={WARNINGS_HREF} replace />;
}
