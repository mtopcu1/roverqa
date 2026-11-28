// Log the lifecycle of runs and jobs from the live events control already publishes, so every path that starts,
// requeues, fails or ends one is covered without a log call at each site. Field names stay stable across components
// (run_id, job_id, agent_id, project_id) so one grep finds a job in control, host and agent logs.
import type { Job, Run } from '@roverqa/shared';
import type { LogFn } from '../credentials/redact.js';
import type { EventBus } from '../events.js';

const RUN_DONE = new Set<Run['status']>(['completed', 'failed', 'cancelled']);
const JOB_DONE = new Set<Job['status']>(['completed', 'failed', 'cancelled']);

export function logLifecycle(bus: EventBus, log: LogFn, jobsOfRun: (runId: string) => number): () => void {
  const runs = new Map<string, Run['status']>();
  const jobs = new Map<string, Job['status']>();
  return bus.tap((_, e) => {
    if (e.type === 'run.updated') {
      const r = e.run;
      const prev = runs.get(r.id);
      if (RUN_DONE.has(r.status)) {
        runs.delete(r.id);
        log('info', 'run ended', {
          run_id: r.id,
          project_id: r.project_id,
          status: r.status,
          end_reason: r.end_reason,
          steps: r.report?.steps ?? null,
          findings: r.report?.findings_reported ?? null,
        });
      } else {
        if (prev === undefined)
          log('info', 'run started', { run_id: r.id, project_id: r.project_id, jobs: jobsOfRun(r.id), build_id: r.build_id });
        runs.set(r.id, r.status);
      }
    } else if (e.type === 'job.updated') {
      const j = e.job;
      const prev = jobs.get(j.id);
      const ids = { job_id: j.id, run_id: j.run_id, project_id: j.project_id, kind: j.kind };
      if (JOB_DONE.has(j.status)) {
        jobs.delete(j.id);
        if (j.status === 'failed') log('warn', 'job failed', { ...ids, agent_id: j.agent_id, outcome: j.outcome_summary });
        return;
      }
      if (j.status === 'queued' && prev !== undefined && prev !== 'queued') log('info', 'job requeued', { ...ids, from: prev });
      jobs.set(j.id, j.status);
    }
  });
}
