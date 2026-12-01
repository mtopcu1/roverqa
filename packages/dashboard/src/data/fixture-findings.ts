// Findings in the fixture adapter: reading a finding and its verification by the engine (fixture-verification.ts),
// and the cause analysis a backfill starts.
import type { Finding, ReproAnalysis } from '@roverqa/shared';
import type { FixtureHandlers } from './fixture-serve.js';
import { fixtureVerification } from './fixture-verification.js';

/** getFinding and getFindingVerification over the sample findings; `finding` answers 404 for an unknown id. */
export function fixtureFindingReads(finding: (id: string | undefined) => Finding): FixtureHandlers {
  return {
    getFinding: (a) => finding(a.params?.finding_id),
    getFindingVerification: (a) => fixtureVerification(finding(a.params?.finding_id)),
  };
}

/** A just-started repro cause analysis (backfill in fixture mode): layer 1 running on the stored repro path. */
export function fixtureAnalysing(f: Finding, at: string): ReproAnalysis {
  return {
    status: 'running',
    stage: 'direct',
    layer: null,
    verified: false,
    flaky: false,
    cause: null,
    short_path: [],
    full_path: f.repro_path,
    hypotheses: [],
    metrics: { replays: 0, analyses: 0, steps_before: f.repro_path.length, steps_after: 0 },
    note: null,
    started_at: at,
    ended_at: null,
  };
}
