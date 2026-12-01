// Findings in the fixture adapter: reading a finding and its verification by the engine, and the cause analysis a
// backfill starts. The sample dataset has no engine, so every finding reads as not verified through it (state `none`).
import type { Finding, FindingVerification, ReproAnalysis } from '@roverqa/shared';
import type { FixtureHandlers } from './fixture-serve.js';

/** One finding's verification, as control answers it without an engine. */
function fixtureVerification(f: Finding): FindingVerification {
  return { finding_id: f.id, state: 'none', plan_id: null, strategies: [], report: null, error: null, updated_at: null };
}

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
