// The Overview's Engine cost card: what finding bugs cost this week, per confirmed bug. Vision runs through the
// configured API (paid per call), perception runs locally on CPU, the brain runs on the user's Claude plan. Under it,
// the leads the engine raised this week, per layer.
import { Link } from 'react-router';
import { costLines, layerBars } from '../data/engine-cost-view.js';
import { useProjectId, useQ } from '../data/hooks.js';
import { LAYER_LABEL } from '../data/leads-view.js';
import { Card, ErrorNote, Loading } from './ui.js';

export function EngineCostCard() {
  const projectId = useProjectId();
  const q = useQ('getEngineCost', projectId ? { params: { project_id: projectId }, query: { days: 7 } } : null);
  const c = q.data;
  return (
    <Card
      title="Engine cost · last 7 days"
      testId="engine-cost"
      right={c && <span className="meta">{`${c.confirmed_bugs} confirmed bug${c.confirmed_bugs === 1 ? '' : 's'}`}</span>}
    >
      {!c && (q.error ? <ErrorNote error={q.error} /> : <Loading what="Adding up the engine cost" />)}
      {c && (
        <>
          <div className="cost-lines">
            {costLines(c).map((l) => (
              <div className="cost-line" key={l.label}>
                <div>
                  <span className="cost-label">{l.label}</span> <span className="muted">{l.where}</span>
                </div>
                <div className="cost-per">{l.perBug}</div>
                <div className="meta">{l.total}</div>
              </div>
            ))}
          </div>
          <div className="cost-leads">
            <div className="meta">
              Leads this week · <Link to="/leads">open Leads</Link>
            </div>
            {layerBars(c).map((b) => (
              <div className="cost-layer" key={b.layer}>
                <span>{LAYER_LABEL[b.layer]}</span>
                <div className="bar">
                  <span style={{ width: `${b.pct}%` }} />
                </div>
                <span className="secondary">{b.n}</span>
              </div>
            ))}
          </div>
        </>
      )}
    </Card>
  );
}
