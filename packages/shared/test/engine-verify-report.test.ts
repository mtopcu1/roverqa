// C6: the verification report, the verdict of a replay with the round that decided it. A broken path or a lost job is never
// "not reproduced": the schema itself refuses such a report.
import { describe, expect, it } from 'vitest';
import {
  AgentMessage,
  DURABLE_AGENT_MESSAGES,
  FindingVerification,
  getRoute,
  PROTOCOL_VERSION,
  parseStrict,
  unknownKeys,
  VERIFY_VERDICTS,
  VerifyAttempt,
  VerifyReport,
} from '../src/index.js';
import { engineFixture } from './helpers/engine.js';

type Obj = Record<string, unknown>;
type Report = Obj & { attempts: Obj[]; round: Obj };
const report = () => engineFixture('verify-report') as Report;
const ok = (r: unknown) => VerifyReport.safeParse(r).success;

/** The sample's round re-judged as not reproduced: every attempt reached the trigger and the symptom wasn't there. */
function notReproduced(r: Report): Report {
  const attempts = r.attempts.map((a) => ({
    ...a,
    outcome: 'not_reproduced',
    reason: null,
    reason_code: null,
    observed: { ...(a.observed as Obj), conditions: [{ kind: 'element_fact', met: false, detail: 'counter shows 11', measured: '11' }] },
  }));
  return {
    ...r,
    attempts,
    verdict: 'not_reproduced',
    reason: 'the counter dropped every time',
    reason_code: 'symptom_absent',
    winning_strategy: null,
    shortest_steps: [],
  };
}

describe('verification report (C6)', () => {
  it('the sample report parses strictly and round-trips', () => {
    const parsed = parseStrict(VerifyReport, report());
    expect(VerifyReport.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
    expect(VERIFY_VERDICTS).toEqual(['reproduced', 'flaky', 'not_reproduced', 'inconclusive']);
  });

  it('is lenient about unknown keys', () => {
    const newer = { ...report(), later: 1 };
    expect(ok(newer)).toBe(true);
    expect(unknownKeys(VerifyReport, newer)).toEqual([{ path: '', keys: ['later'] }]);
  });

  it('reproduced needs confirm_min reproduced attempts, otherwise it is flaky', () => {
    const r = report();
    const [first, ...rest] = r.attempts;
    const one = [
      first,
      ...rest.map((a) => ({
        ...a,
        outcome: 'not_reproduced',
        reason_code: null,
        observed: { conditions: [{ kind: 'element_fact', met: false, detail: null, measured: '11' }] },
      })),
    ];
    expect(ok({ ...r, attempts: one })).toBe(false);
    expect(ok({ ...r, attempts: one, verdict: 'flaky', reason_code: 'partial' })).toBe(true);
  });

  it('not_reproduced: every planned attempt reached the trigger and saw no symptom', () => {
    expect(ok(notReproduced(report()))).toBe(true);
  });

  it('a broken path is never not_reproduced', () => {
    const r = notReproduced(report());
    const broken = r.attempts.map((a, i) =>
      i === 0 ? { ...a, reached_trigger: false, outcome: 'inconclusive', reason_code: 'path_broken', observed: { conditions: [] } } : a,
    );
    expect(ok({ ...r, attempts: broken })).toBe(false);
    expect(ok({ ...r, attempts: broken, verdict: 'inconclusive', reason_code: 'path_broken' })).toBe(true);
  });

  it('a lost job (fewer attempts than planned) is never not_reproduced', () => {
    const r = notReproduced(report());
    expect(ok({ ...r, attempts: r.attempts.slice(0, 1) })).toBe(false);
    expect(ok({ ...r, attempts: r.attempts.slice(0, 1), verdict: 'inconclusive', reason_code: 'job_lost' })).toBe(true);
    expect(ok({ ...r, attempts: [], round: null, verdict: 'inconclusive', reason_code: 'job_lost' })).toBe(true);
  });

  it('symptom_absent is the only reason for not_reproduced, and only for it', () => {
    const r = notReproduced(report());
    expect(ok({ ...r, reason_code: 'deadline' })).toBe(false);
    expect(ok({ ...report(), verdict: 'inconclusive', reason_code: 'symptom_absent', winning_strategy: null })).toBe(false);
  });

  it('an attempt that never reached the trigger is inconclusive', () => {
    const a = report().attempts[0] as Obj;
    expect(VerifyAttempt.safeParse({ ...a, reached_trigger: false }).success).toBe(false);
    expect(VerifyAttempt.safeParse({ ...a, reached_trigger: false, outcome: 'inconclusive', reason_code: 'wrong_screen' }).success).toBe(
      true,
    );
  });

  it('a reproduced attempt met every condition', () => {
    const a = report().attempts[0] as Obj;
    const observed = { conditions: [{ kind: 'element_fact', met: null, detail: 'counter not found', measured: null }] };
    expect(VerifyAttempt.safeParse({ ...a, observed }).success).toBe(false);
  });

  it('carries the environment and the full path with the shortest steps marked; older reports without them parse', () => {
    const parsed = VerifyReport.parse(report());
    expect(parsed.environment?.fresh_start).toBe('reset');
    const marked = (parsed.full_path ?? []).filter((s) => s.in_shortest).map((s) => s.step.instruction);
    expect(marked).toEqual([parsed.shortest_steps[0]?.instruction, parsed.shortest_steps.at(-1)?.instruction]);
    const { full_path: _f, environment: _e, ...older } = report();
    expect(ok(older)).toBe(true);
  });

  it('an unknown reason code reads as error and keeps the code as sent', () => {
    const r = { ...report(), attempts: [], round: null, verdict: 'inconclusive', winning_strategy: null, shortest_steps: [] };
    const parsed = VerifyReport.parse({ ...r, reason_code: 'gpu_unavailable' });
    expect(parsed.reason_code).toBe('error');
    expect(parsed.reason_code_raw).toBe('gpu_unavailable');
    expect(VerifyReport.parse({ ...r, reason_code: 'deadline' }).reason_code_raw).toBeUndefined();
    const a = report().attempts[0] as Obj;
    const attempt = VerifyAttempt.parse({ ...a, reached_trigger: false, outcome: 'inconclusive', reason_code: 'tab_crashed' });
    expect([attempt.reason_code, attempt.reason_code_raw]).toEqual(['error', 'tab_crashed']);
  });

  it('a near miss is a not_reproduced attempt', () => {
    const a = notReproduced(report()).attempts[0] as Obj;
    expect(VerifyAttempt.safeParse({ ...a, near_miss: true }).success).toBe(true);
    expect(VerifyAttempt.safeParse({ ...report().attempts[0], near_miss: true }).success).toBe(false);
  });

  it('the agent reports each attempt as a durable verify.attempt frame', () => {
    expect(DURABLE_AGENT_MESSAGES).toContain('verify.attempt');
    const frame = {
      v: PROTOCOL_VERSION,
      id: 'f1',
      ts: '2026-11-24T10:20:00.000Z',
      seq: 4,
      type: 'verify.attempt',
      payload: { attempt: report().attempts[0] },
    };
    expect(AgentMessage.parse(frame).type).toBe('verify.attempt');
  });

  it('an attempt may say how many steps it got through; older attempts without it parse', () => {
    const a = report().attempts[0] as Obj;
    expect(VerifyAttempt.parse({ ...a, steps_reached: 3 }).steps_reached).toBe(3);
    expect(VerifyAttempt.parse({ ...a, steps_reached: null }).steps_reached).toBeNull();
    expect(VerifyAttempt.parse(a).steps_reached).toBeUndefined();
    expect(VerifyAttempt.safeParse({ ...a, steps_reached: -1 }).success).toBe(false);
  });
});

describe("a finding's verification (getFindingVerification)", () => {
  const plan = engineFixture('verify-plan') as Obj & { strategies: Obj[] };
  const done = () => ({
    finding_id: 'fnd_lead0001',
    state: 'done',
    plan_id: 'plan-lead0001a',
    strategies: plan.strategies,
    report: report(),
    error: null,
    updated_at: '2026-11-24T10:21:00.000Z',
  });

  it('carries the planned strategies in order and the engine report', () => {
    const v = FindingVerification.parse(done());
    expect(v.strategies.map((s) => s.kind)).toEqual(plan.strategies.map((s) => s.kind));
    expect(v.report?.verdict).toBe('reproduced');
  });

  it('a finding the engine did not verify reads state none, without plan or report', () => {
    const none = { finding_id: 'fnd_lead0001', state: 'none', plan_id: null, strategies: [], report: null, error: null, updated_at: null };
    expect(FindingVerification.parse(none).state).toBe('none');
  });

  it('a report that breaks the contract does not pass as a verification', () => {
    const r = report();
    expect(FindingVerification.safeParse({ ...done(), report: { ...r, verdict: 'not_reproduced' } }).success).toBe(false);
    expect(FindingVerification.safeParse({ ...done(), state: 'decided' }).success).toBe(false);
  });

  it('is a control route under the finding', () => {
    const route = getRoute('getFindingVerification');
    expect([route.method, route.path]).toEqual(['get', '/api/v1/findings/{finding_id}/verification']);
  });
});
