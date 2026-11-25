// Hypothesis log of a finding (docs/findings.md#shortest-repro-path): every candidate path and hypothesis Rover
// tried, cheapest layer first, with its replay result. Collapsed by default; the project's log exports as JSON.
import { REPRO_LAYER_UI, type ReproAnalysis } from '@roverqa/shared';
import { useState } from 'react';
import { hypothesisTone } from '../../data/derive.js';
import { useApi } from '../../data/hooks.js';
import { Badge, ErrorNote } from '../ui.js';

const STATUS_LABEL: Record<string, string> = {
  pending: 'waiting',
  running: 'replaying',
  reproduced: 'reproduced',
  partial: 'partly reproduced',
  not_reproduced: 'not reproduced',
  path_failed: 'path broke',
  skipped: 'skipped',
  error: 'error',
};

export function ReproLog({ analysis: a, projectId }: { analysis: ReproAnalysis; projectId: string | null }) {
  const api = useApi();
  const [error, setError] = useState<unknown>(null);
  const exportLog = async () => {
    if (!projectId) return;
    setError(null);
    try {
      const log = await api.call('exportReproLog', { params: { project_id: projectId } });
      const url = URL.createObjectURL(new Blob([JSON.stringify(log, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `repro-log-${projectId}.json`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e);
    }
  };
  const m = a.metrics;
  return (
    <details className="repro-log" data-testid="repro-log">
      <summary>
        Hypothesis log · {a.hypotheses.length} tried · {m.replays} replay{m.replays === 1 ? '' : 's'}
        {m.analyses ? ` · ${m.analyses} analysis call${m.analyses === 1 ? '' : 's'}` : ''} · {m.steps_before} → {m.steps_after} steps
      </summary>
      <table className="repro-log-table">
        <thead>
          <tr>
            <th scope="col" className="repro-log-cell head">
              Layer
            </th>
            <th scope="col" className="repro-log-cell head">
              Candidate
            </th>
            <th scope="col" className="repro-log-cell head">
              Steps
            </th>
            <th scope="col" className="repro-log-cell head">
              Result
            </th>
          </tr>
        </thead>
        <tbody>
          {a.hypotheses.map((h) => (
            <tr key={h.id} data-testid="repro-hypothesis">
              <td className="repro-log-cell nowrap">
                {REPRO_LAYER_UI[h.layer].label}
                {h.rank > 1 ? ` #${h.rank}` : ''}
              </td>
              <td className="repro-log-cell">
                {h.summary}
                {h.note && <div className="meta">{h.note}</div>}
              </td>
              <td className="repro-log-cell num">{h.path.length || '–'}</td>
              <td className="repro-log-cell nowrap">
                <Badge tone={hypothesisTone(h.status)}>{STATUS_LABEL[h.status] ?? h.status}</Badge>
                {h.attempts > 0 && <span className="meta"> {`${h.reproduced}/${h.attempts}`}</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <ErrorNote error={error} />
      <button type="button" className="btn sm" onClick={exportLog} disabled={!projectId} data-testid="repro-log-export">
        Export the project's log (JSON)
      </button>
    </details>
  );
}
