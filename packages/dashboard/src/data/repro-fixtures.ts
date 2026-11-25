// Extra sample findings for the repro cause analysis states the shared dataset doesn't cover (it has one finding per
// winning layer: direct, recorded, inferred, unexplained). Derived from those, so screens, steps and screenshots stay
// consistent: not analyzed yet, analysis running, a flaky (likely, not verified) short path, and a failed analysis.
// Fixture mode only (the browser bundle); the contract tests use the shared dataset as is.
import type { Finding, FixtureBundle, ReproAnalysis, ReproHypothesis } from '@roverqa/shared';

const plus = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();

export const REPRO_STATE_IDS = {
  notAnalyzed: 'fnd_tb0101',
  running: 'fnd_tb0102',
  flaky: 'fnd_tb0103',
  error: 'fnd_tb0104',
} as const;

export function reproStateFindings(base: readonly Finding[]): Finding[] {
  const byId = (id: string) => base.find((f) => f.id === id);
  const direct = byId('fnd_tb0001');
  const recorded = byId('fnd_tb0002');
  const unexplained = byId('fnd_tb0005');
  if (!direct?.repro_analysis || !recorded?.repro_analysis || !unexplained?.repro_analysis) return [];
  const out: Finding[] = [];
  const clone = <T>(v: T): T => structuredClone(v);
  const confirmed = (f: Finding, id: string, title: string, rowid: number): Finding => ({
    ...clone(f),
    id,
    title,
    status: 'confirmed',
    issue: null,
    dedupe_embedding: f.dedupe_embedding ? { ...f.dedupe_embedding, rowid } : f.dedupe_embedding,
    history: clone(f.history).filter((e) => e.to !== 'filed'),
  });

  // Confirmed before the analysis existed: "Not analyzed yet" + Analyze.
  {
    const f = confirmed(direct, REPRO_STATE_IDS.notAnalyzed, 'Renaming a task to an empty title shows a raw "{title}" placeholder', 101);
    f.repro_analysis = undefined;
    out.push(f);
  }

  // Running: layer 1 failed, the best recorded candidate is being replayed.
  {
    const f = confirmed(recorded, REPRO_STATE_IDS.running, 'Filtering by a label after archiving a task shows "No tasks match"', 102);
    const a = clone(recorded.repro_analysis);
    const [d, r1, r2] = a.hypotheses as [ReproHypothesis, ReproHypothesis, ReproHypothesis];
    f.repro_analysis = {
      ...a,
      status: 'running',
      stage: 'recorded',
      layer: null,
      verified: false,
      cause: null,
      short_path: [],
      hypotheses: [d, { ...r1, status: 'running', attempts: 1, reproduced: 1, ended_at: null }, { ...r2, status: 'pending', note: null }],
      metrics: { ...a.metrics, replays: d.attempts + 1, steps_after: 0 },
      ended_at: null,
    };
    out.push(f);
  }

  // Flaky: the recorded short path reproduced 2 of 3 times: kept, marked likely, not escalated.
  {
    const f = confirmed(recorded, REPRO_STATE_IDS.flaky, 'Deleting the only "urgent" task sometimes empties the urgent filter', 103);
    const a = clone(recorded.repro_analysis);
    const likely = <S extends { relevance?: unknown }>(s: S): S => (s.relevance === 'verified' ? { ...s, relevance: 'likely' } : s);
    const hyps = a.hypotheses.map((h) =>
      h.layer === 'recorded' && h.rank === 1 ? { ...h, status: 'partial' as const, reproduced: 2, path: h.path.map(likely) } : h,
    );
    f.repro_analysis = {
      ...a,
      verified: false,
      flaky: true,
      short_path: a.short_path.map(likely),
      full_path: a.full_path.map(likely),
      hypotheses: hyps,
      metrics: { ...a.metrics, replays: hyps.reduce((s, h) => s + h.attempts, 0) },
      note: 'The short path reproduced 2 of 3 times: kept and marked flaky',
    } satisfies ReproAnalysis;
    out.push(f);
  }

  // Error: the analysis gave up (e.g. the brain call failed); offer Analyze again.
  {
    const f = confirmed(unexplained, REPRO_STATE_IDS.error, 'The Members tab lists every member twice', 104);
    const a = clone(unexplained.repro_analysis);
    f.repro_analysis = {
      ...a,
      status: 'error',
      stage: null,
      layer: null,
      cause: null,
      short_path: [],
      hypotheses: a.hypotheses.slice(0, 1),
      metrics: { ...a.metrics, replays: a.hypotheses[0]?.attempts ?? 0, analyses: 0, steps_after: 0 },
      note: 'The analysis call failed twice: no candidates to replay',
      ended_at: plus(a.started_at, 120_000),
    };
    out.push(f);
  }
  return out;
}

/** The bundle with the extra repro-state findings appended. */
export function withReproStates(b: FixtureBundle): FixtureBundle {
  return { ...b, findings: [...b.findings, ...reproStateFindings(b.findings)] };
}
