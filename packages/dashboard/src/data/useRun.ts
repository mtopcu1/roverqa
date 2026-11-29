// Shared page data: the current run (running, else latest) and its sessions' steps.
import type { Run } from '@roverqa/shared';
import { useManySessionSteps, useProjectId, useQ } from './hooks.js';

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
