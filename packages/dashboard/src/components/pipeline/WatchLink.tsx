// "Watch" for a job: the live feed while its newest session is open on a live agent, the session player (the Runs
// replay) once the session is over or the agent is gone.
import type { Finding } from '@roverqa/shared';
import { Link } from 'react-router';
import { watchTarget } from '../../data/derive.js';
import { usePipeline, useQ } from '../../data/hooks.js';
import { entryOfFinding } from '../../data/pipeline-view.js';

/** "Watch live" or "Watch replay" for a job and the agent on it. */
export function WatchLink({ agentId, jobId, testId }: { agentId: string | null; jobId: string | null; testId?: string }) {
  const agents = useQ('listAgents', {});
  const sessions = useQ('listJobSessions', jobId ? { params: { job_id: jobId } } : null);
  const t = watchTarget(
    agents.data?.find((a) => a.id === agentId),
    sessions.data ?? [],
  );
  if (!t) return null;
  return (
    <Link className="btn sm" to={t.to} data-testid={testId} data-live={t.live}>
      {t.live ? 'Watch live' : 'Watch replay'}
    </Link>
  );
}

/** "Watch" on a finding: its repro or analysis job while it has one, else the session it was reported in, in the player. */
export function FindingWatch({ finding: f }: { finding: Pick<Finding, 'id' | 'reported_session_id' | 'reported_step_id'> }) {
  const entry = entryOfFinding(usePipeline().data, f.id);
  if (entry?.job_id) return <WatchLink agentId={entry.agent_id} jobId={entry.job_id} testId="finding-watch" />;
  return (
    <Link className="btn sm" to={`/runs?session=${f.reported_session_id}&step=${f.reported_step_id}`} data-testid="finding-watch">
      Watch replay
    </Link>
  );
}
