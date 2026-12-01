// Fixture verifications by the engine, served the way control answers getFindingVerification: built from the
// contract's sample plan and report, fitted to the sample findings.
// - fnd_tb0002: the first strategy broke at step 2, the shortest visible path reproduced 3/3 (the broken-step ladder);
// - fnd_tb0001: two strategies did not reproduce, the path from a cause hypothesis did; the full path was skipped;
// - fnd_tb0004: flaky, 1 of 3 on the first strategy, one attempt undecided on a busy host;
// - fnd_tb0003: still verifying (the first strategy is running);
// - the others were verified before an engine was enabled (state none), so fnd_tb0005 keeps "cause not found".
import { type Finding, FindingVerification, type ReproStep, VerifyAttempt, VerifyReport, VerifyStrategy } from '@roverqa/shared';
import plan from '@roverqa/shared/fixtures/engine/verify-plan.json';
import sample from '@roverqa/shared/fixtures/engine/verify-report.json';

const png = (sha256: string) => ({ sha256, mime: 'image/png' as const, width: 1280, height: 720, masked: false });
const BEFORE = '57fb337b7cefd87de625addc6964bca3661b6aebe1474ef4627e1cec8906998d';

type Verdict = 'reproduced' | 'not_reproduced' | 'inconclusive';
type Round = { strategy: number; reproduced: number; verdict: VerifyReport['verdict']; note: string | null };

interface Spec {
  verdict: VerifyReport['verdict'];
  reason: string;
  /** The deciding round: its strategy and each attempt's outcome. */
  round: { strategy: number; outcomes: Verdict[]; confirm_min: number; broken?: string };
  rounds: Round[];
  loads: number[];
}

const SPECS: Record<string, Spec> = {
  fnd_tb0002: {
    verdict: 'reproduced',
    reason: '3 of 3 attempts on a fresh app showed "No tasks match" with the label filter on',
    round: { strategy: 1, outcomes: ['reproduced', 'reproduced', 'reproduced'], confirm_min: 2 },
    rounds: [
      { strategy: 0, reproduced: 0, verdict: 'inconclusive', note: 'path broke at step 2 (the label filter menu was not found)' },
      { strategy: 1, reproduced: 3, verdict: 'reproduced', note: null },
    ],
    loads: [0.31, 0.42, 0.38],
  },
  fnd_tb0001: {
    verdict: 'reproduced',
    reason: '2 of 3 attempts on a fresh app showed the raw "{title}" placeholder after saving',
    round: { strategy: 2, outcomes: ['reproduced', 'reproduced', 'not_reproduced'], confirm_min: 2 },
    rounds: [
      { strategy: 0, reproduced: 0, verdict: 'not_reproduced', note: null },
      { strategy: 1, reproduced: 0, verdict: 'not_reproduced', note: null },
      { strategy: 2, reproduced: 2, verdict: 'reproduced', note: null },
    ],
    loads: [0.22, 0.27, 0.25],
  },
  fnd_tb0004: {
    verdict: 'flaky',
    reason: '1 of 3 attempts on a fresh app showed a blank detail page after a minute idle',
    round: {
      strategy: 0,
      outcomes: ['not_reproduced', 'reproduced', 'inconclusive'],
      confirm_min: 2,
      broken: 'host busy (load 1.40 per CPU)',
    },
    rounds: [{ strategy: 0, reproduced: 1, verdict: 'flaky', note: null }],
    loads: [0.48, 0.51, 1.4],
  },
};

const strategies = plan.strategies.map((s) => VerifyStrategy.parse(s));
const sampleReport = VerifyReport.parse(sample);
const template = VerifyAttempt.parse(sample.attempts[0]);

/** The sample plan's strategy at this index. */
function strategyAt(i: number): VerifyStrategy {
  const s = strategies[i];
  if (!s) throw new Error(`the sample plan has no strategy ${i}`);
  return s;
}

/** The finding's recorded path with its last step as the trigger. */
function steps(f: Finding): ReproStep[] {
  return f.repro_path.map((s, i, all) => ({ ...s, trigger: i === all.length - 1 }));
}

function attempt(f: Finding, spec: Spec, outcome: Verdict, i: number): VerifyAttempt {
  const strategy = spec.round.strategy;
  const at = new Date(Date.parse(f.reported_at) + (10 + i) * 60_000);
  const shot = f.evidence.find((e) => e.kind === 'screenshot')?.image ?? png(BEFORE);
  const met = outcome === 'reproduced';
  const reached = outcome !== 'inconclusive';
  return {
    ...template,
    plan_id: `plan-${f.id}`,
    finding_id: f.id,
    job_id: `job_verify${f.id.slice(-4)}`,
    strategy,
    strategy_kind: strategyAt(strategy).kind,
    index: i,
    started_at: at.toISOString(),
    ended_at: new Date(at.getTime() + 40_000).toISOString(),
    reached_trigger: reached,
    steps_reached: reached ? f.repro_path.length : Math.max(f.repro_path.length - 1, 0),
    outcome,
    near_miss: false,
    reason_code: outcome === 'inconclusive' ? 'host_busy' : null,
    reason:
      outcome === 'inconclusive' ? (spec.round.broken ?? null) : outcome === 'not_reproduced' ? 'the app showed the expected result' : null,
    observed: {
      ...template.observed,
      conditions: [{ kind: 'visual_question', met: reached ? met : null, detail: f.symptom_check, measured: met ? 'yes' : 'no' }],
    },
    evidence: { before: png(BEFORE), after: shot, frames: [] },
    host_load: spec.loads[i] ?? null,
  };
}

function report(f: Finding, spec: Spec): VerifyReport {
  const shortest = steps(f);
  const won = spec.verdict === 'reproduced' || spec.verdict === 'flaky';
  const extra: ReproStep = {
    instruction: 'click Board in the sidebar',
    transition_id: null,
    expected_screen_id: 'scr_board',
    trigger: false,
  };
  const [first, ...rest] = shortest;
  const full = [...(first ? [first] : []), extra, ...rest].map((s) => ({ step: s, in_shortest: s !== extra }));
  return {
    ...sampleReport,
    plan_id: `plan-${f.id}`,
    finding_id: f.id,
    verdict: spec.verdict,
    reason_code: spec.verdict === 'reproduced' ? 'confirmed' : spec.verdict === 'flaky' ? 'partial' : 'symptom_absent',
    reason_code_raw: null,
    reason: spec.reason,
    winning_strategy: won ? { index: spec.round.strategy, kind: strategyAt(spec.round.strategy).kind } : null,
    shortest_steps: shortest,
    full_path: full,
    round: {
      strategy: spec.round.strategy,
      kind: strategyAt(spec.round.strategy).kind,
      attempts_planned: spec.round.outcomes.length,
      confirm_min: spec.round.confirm_min,
    },
    attempts: spec.round.outcomes.map((o, i) => attempt(f, spec, o, i)),
    hypotheses: spec.rounds.map((r) => ({
      strategy: r.strategy,
      kind: strategyAt(r.strategy).kind,
      hypothesis_id: strategyAt(r.strategy).hypothesis?.id ?? null,
      summary: strategyAt(r.strategy).hypothesis?.summary ?? null,
      attempts: 3,
      reproduced: r.reproduced,
      verdict: r.verdict,
      note: r.note,
    })),
    environment: {
      app_version: '1.4.2',
      viewport: { width: 1280, height: 720, device_scale_factor: 1 },
      fresh_start: 'warm',
      host_load: Math.max(...spec.loads),
    },
    finished_at: new Date(Date.parse(f.reported_at) + 20 * 60_000).toISOString(),
  };
}

/** One finding's verification, as control answers it. */
export function fixtureVerification(f: Finding): FindingVerification {
  const spec = SPECS[f.id];
  const common = { finding_id: f.id, error: null };
  if (spec)
    return FindingVerification.parse({
      ...common,
      state: 'done',
      plan_id: `plan-${f.id}`,
      strategies,
      report: report(f, spec),
      updated_at: new Date(Date.parse(f.reported_at) + 20 * 60_000).toISOString(),
    });
  if (f.status === 'suspect' || f.status === 'repro_queued' || f.status === 'repro_running')
    return { ...common, state: 'running', plan_id: `plan-${f.id}`, strategies, report: null, updated_at: f.updated_at };
  return { ...common, state: 'none', plan_id: null, strategies: [], report: null, updated_at: null };
}
