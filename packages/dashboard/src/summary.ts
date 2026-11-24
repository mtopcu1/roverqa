// Pure helpers the stub page uses. The dashboard session replaces the stub with real views.
import type { FixtureBundle } from '@roverqa/shared';

export interface Overview {
  runs: number;
  /** Steps in finished runs (from run reports). */
  steps: number;
  screens: number;
  flows: number;
  findingsByStatus: Record<string, number>;
}

export function overview(b: Pick<FixtureBundle, 'runs' | 'screens' | 'flows' | 'findings'>): Overview {
  const findingsByStatus: Record<string, number> = {};
  for (const f of b.findings) findingsByStatus[f.status] = (findingsByStatus[f.status] ?? 0) + 1;
  return {
    runs: b.runs.length,
    steps: b.runs.reduce((n, r) => n + (r.report?.steps ?? 0), 0),
    screens: b.screens.length,
    flows: b.flows.length,
    findingsByStatus,
  };
}
