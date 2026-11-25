// Live feed header for an agent on a repro or analysis job ("Watch live"): which finding, where in the pipeline
// (stage, layer, hypothesis, attempt k/n, replay step i of n and the screen it should reach), how each attempt ended
// and why, and control's log for the finding.
import { type PipelineFinding, stageName, stageText, statusLine } from '@roverqa/shared';
import { Link } from 'react-router';
import { fmtClock } from '../../data/format.js';
import { attemptText, attemptTone } from '../../data/pipeline-view.js';
import { Badge, Card } from '../ui.js';

const PHASE: Record<NonNullable<PipelineFinding['stage']['step']>['phase'], string> = {
  reset: 'resetting the app',
  setup: 'signing in',
  replay: 'replaying recorded actions',
  ai_steps: 'AI-located steps',
  brain: 'brain-guided',
  check: 'checking the symptom',
};

export function WatchHeader({ entry, agentName }: { entry: PipelineFinding; agentName: (id: string) => string }) {
  const s = entry.stage;
  const layer = stageName(s.stage);
  return (
    <Card className="watch-head" testId="watch-header">
      <div className="watch-title">
        <Badge tone="info">{entry.severity}</Badge>
        <Link to={`/findings/${entry.finding_id}`} data-testid="watch-finding">
          {entry.title}
        </Link>
      </div>
      <div className="meta" data-testid="status-line">
        {statusLine(entry, agentName)}
      </div>
      <div className="watch-grid">
        <div>
          <Kv k="Stage" testId="watch-stage">
            {stageText(s)}
          </Kv>
          {layer && (
            <Kv k="Layer" testId="watch-layer">
              {layer}
            </Kv>
          )}
          {s.hypothesis && (
            <Kv k="Hypothesis" testId="watch-hypothesis">
              {s.hypothesis.index}/{s.hypothesis.of}: {s.hypothesis.summary}
            </Kv>
          )}
          {s.attempt && (
            <Kv k="Attempt" testId="watch-attempt">
              {s.attempt.index}/{s.attempt.of}
            </Kv>
          )}
          {s.step && (
            <Kv k="Replay" testId="watch-step">
              step {s.step.index} of {s.step.of}
              {s.step.expected_screen ? `, expects "${s.step.expected_screen}"` : ''} · {PHASE[s.step.phase]}
            </Kv>
          )}
          {entry.attempts.length > 0 && (
            <ul className="watch-attempts" data-testid="watch-attempts" style={{ marginTop: 12 }}>
              {entry.attempts.map((a) => (
                <li key={a.index} data-outcome={a.outcome ?? 'running'}>
                  <Badge tone={attemptTone(a)}>{a.outcome ? a.outcome.replace(/_/g, ' ') : 'running'}</Badge> {attemptText(a)}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div>
          <div className="k meta" style={{ marginBottom: 6 }}>
            Pipeline log
          </div>
          {entry.log.length ? (
            <ul className="watch-log" data-testid="watch-log">
              {entry.log.map((l) => (
                <li key={`${l.at}-${l.text}`}>
                  <span className="meta">{fmtClock(l.at)}</span>
                  <span>{l.text}</span>
                </li>
              ))}
            </ul>
          ) : (
            <span className="meta">Nothing logged yet.</span>
          )}
        </div>
      </div>
    </Card>
  );
}

function Kv({ k, testId, children }: { k: string; testId: string; children: React.ReactNode }) {
  return (
    <div className="kv-row" style={{ marginTop: 6 }} data-testid={testId}>
      <span className="k" style={{ width: 80 }}>
        {k}
      </span>
      <span>{children}</span>
    </div>
  );
}
