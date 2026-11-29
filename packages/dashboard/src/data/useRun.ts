// Shared page data: the current run (running, else latest), its sessions' steps, and finding → agent lookups.
import type { Finding, Run } from '@roverqa/shared';
import { useQueries } from '@tanstack/react-query';
import { useApi, useManySessionSteps, useProjectId, useQ } from './hooks.js';

export function useCurrentRun() {
  const projectId = useProjectId();
  const runs = useQ('listRuns', projectId ? { params: { project_id: projectId }, query: { limit: 100 } } : null);
  const items = runs.data?.items ?? [];
  const current: Run | null = items.find((r) => r.status === 'running') ?? items[0] ?? null;
  const detail = useQ('getRun', current ? { params: { run_id: current.id } } : null);
  const sessions = detail.data?.sessions ?? [];
  const stepQueries = useManySessionSteps(sessions.map((s) => s.id));
  const steps = stepQueries.flatMap((q) => q.data ?? []);
  return {
    runs: items,
    runsTotal: runs.data?.page.total,
    current,
    detail: detail.data ?? null,
    sessions,
    steps,
    loading: runs.isLoading || detail.isLoading,
    /** The run list query, for its loading and error states. */
    query: runs,
  };
}

/**
 * Agent name per finding (finding → reported step → job → agent). Cached per id, so lists stay cheap. One query per
 * distinct step: findings reported on the same step (a duplicate cluster) share it.
 */
export function useFindingAgents(findings: readonly Pick<Finding, 'id' | 'reported_step_id'>[]): Map<string, string> {
  const api = useApi();
  const agents = useQ('listAgents', {});
  const stepIds = [...new Set(findings.map((f) => f.reported_step_id))];
  const steps = useQueries({
    queries: stepIds.map((id) => ({
      queryKey: ['getStep', { params: { step_id: id } }],
      queryFn: () => api.call('getStep', { params: { step_id: id } }),
      staleTime: Number.POSITIVE_INFINITY,
    })),
  });
  const jobOfStep = new Map(steps.map((s, i) => [stepIds[i], s.data?.job_id]));
  const jobIds = [...new Set([...jobOfStep.values()].filter((x): x is string => !!x))];
  const jobs = useQueries({
    queries: jobIds.map((id) => ({
      queryKey: ['getJob', { params: { job_id: id } }],
      queryFn: () => api.call('getJob', { params: { job_id: id } }),
      staleTime: 60_000,
    })),
  });
  const out = new Map<string, string>();
  for (const f of findings) {
    const jobId = jobOfStep.get(f.reported_step_id);
    const job = jobs.find((j) => j.data?.id === jobId)?.data;
    const agent = agents.data?.find((a) => a.id === job?.agent_id);
    if (agent) out.set(f.id, agent.name);
  }
  return out;
}
