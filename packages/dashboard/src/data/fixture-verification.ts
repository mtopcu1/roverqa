// Fixture verifications, served the way control answers getFindingVerification: the checks of the leads a sample
// finding was made of, each with its strategies and the verdict as sent.
// - fnd_tb0002: the first strategy could not reach the place, the second showed the problem three times (reproduced);
// - fnd_tb0001: two strategies were clear, the third showed the problem twice (reproduced);
// - fnd_tb0004: a first check could not say (a service was out of budget), the second is flaky;
// - fnd_tb0003: still being checked (a plan is being replayed);
// - fnd_tb0006: a reproduced check from before leads were kept as sent (read only);
// - the others have no check, so fnd_tb0005 keeps "cause not found".
import { type Finding, FindingVerification } from '@roverqa/shared';

type Said = 'violated' | 'clear' | { reason: string; detail?: string; infra?: { service: string; kind: string } };

interface CheckSpec {
  lead: string;
  state: 'requested' | 'running' | 'judged' | 'stopped';
  strategies: string[];
  /** The verdict and each attempt as [strategy, what it showed]; none while the check is not judged. */
  verdict?: { type: 'reproduced' | 'not_reproduced' | 'flaky' } | { type: 'could_not_check'; reason: Exclude<Said, string> };
  attempts?: [strategy: string, said: Said][];
}

const SPECS: Record<string, { checks: CheckSpec[]; read_only?: boolean }> = {
  fnd_tb0002: {
    checks: [
      {
        lead: 'led_run1a1x041',
        state: 'judged',
        strategies: ['shortened_full_path', 'shortest_visible_path'],
        verdict: { type: 'reproduced' },
        attempts: [
          ['shortened_full_path', { reason: 'diverged', detail: 'the label filter menu was not found' }],
          ['shortest_visible_path', 'violated'],
          ['shortest_visible_path', 'violated'],
          ['shortest_visible_path', 'violated'],
        ],
      },
    ],
  },
  fnd_tb0001: {
    checks: [
      {
        lead: 'led_run1a1x081',
        state: 'judged',
        strategies: ['shortened_full_path', 'shortest_visible_path', 'brain_hypothesis'],
        verdict: { type: 'reproduced' },
        attempts: [
          ['shortened_full_path', 'clear'],
          ['shortest_visible_path', 'clear'],
          ['brain_hypothesis', 'violated'],
          ['brain_hypothesis', 'violated'],
          ['brain_hypothesis', 'clear'],
        ],
      },
    ],
  },
  fnd_tb0004: {
    checks: [
      {
        lead: 'led_run1a1x091',
        state: 'judged',
        strategies: ['shortened_full_path'],
        verdict: { type: 'could_not_check', reason: { reason: 'infra', infra: { service: 'vision', kind: 'budget' } } },
        attempts: [['shortened_full_path', { reason: 'infra', infra: { service: 'vision', kind: 'budget' } }]],
      },
      {
        lead: 'led_run1a1x091',
        state: 'judged',
        strategies: ['shortened_full_path'],
        verdict: { type: 'flaky' },
        attempts: [
          ['shortened_full_path', 'clear'],
          ['shortened_full_path', 'violated'],
          ['shortened_full_path', { reason: 'app_unhealthy', detail: 'the app did not answer after a minute idle' }],
        ],
      },
    ],
  },
  fnd_tb0003: { checks: [{ lead: 'led_run1a1x061', state: 'running', strategies: ['shortened_full_path'] }] },
  fnd_tb0006: {
    read_only: true,
    checks: [
      {
        lead: 'led_run0a1x011',
        state: 'judged',
        strategies: ['full_path'],
        verdict: { type: 'reproduced' },
        attempts: [['full_path', 'violated']],
      },
    ],
  },
};

const unknown = (u: Exclude<Said, string>) => ({ known: false, ...u });

function judgement(said: Said, f: Finding, n: number) {
  if (said === 'clear') return { result: 'clear', confidence: 0.9 };
  if (said === 'violated')
    return {
      result: 'violated',
      measurement: { type: 'effect', input_id: `inp_${f.id.slice(4)}x${n}`, text: f.symptom_check },
      confidence: 0.86,
      reason_code: 'symptom_seen',
    };
  return { result: 'unknown', ...unknown(said) };
}

/** One finding's verification, as control answers it. */
export function fixtureVerification(f: Finding): FindingVerification {
  const spec = SPECS[f.id];
  const at = (min: number) => new Date(Date.parse(f.reported_at) + min * 60_000).toISOString();
  return FindingVerification.parse({
    finding_id: f.id,
    read_only: spec?.read_only ?? false,
    checks: (spec?.checks ?? []).map((c, i) => ({
      lead_id: c.lead,
      state: c.state,
      waiting: null,
      strategies: c.strategies,
      verdict: c.verdict
        ? {
            lead_id: c.lead,
            verdict: c.verdict.type === 'could_not_check' ? { type: c.verdict.type, reason: unknown(c.verdict.reason) } : c.verdict,
            attempts: (c.attempts ?? []).map(([strategy, said], n) => ({
              attempt_id: `att_${f.id.slice(4)}c${i}a${n}`,
              strategy,
              judgement: judgement(said, f, n),
            })),
          }
        : null,
      requested_at: at(5 + i * 20),
      updated_at: c.state === 'judged' ? at(20 + i * 20) : f.updated_at,
    })),
  });
}
