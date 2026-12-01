// C5: the RAVE plan, how to replay a lead on a fresh app and what to measure.
import { describe, expect, it } from 'vitest';
import {
  JobAssignment,
  parseStrict,
  RAVE_CONDITION_KINDS,
  RAVE_STRATEGIES,
  RaveAssignment,
  RaveCondition,
  RavePlan,
  unknownKeys,
} from '../src/index.js';
import { engineFixture } from './helpers/engine.js';

type Obj = Record<string, unknown>;
const plan = () => engineFixture('rave-plan') as Obj & { strategies: Obj[]; conditions: Obj[] };
const ok = (p: unknown) => RavePlan.safeParse(p).success;

describe('RAVE plan (C5)', () => {
  it('the sample plan parses strictly and round-trips', () => {
    const parsed = parseStrict(RavePlan, plan());
    expect(RavePlan.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });

  it('is lenient about unknown keys', () => {
    const newer = { ...plan(), later: true };
    expect(ok(newer)).toBe(true);
    expect(unknownKeys(RavePlan, newer)).toEqual([{ path: '', keys: ['later'] }]);
  });

  it('names the four strategies, full path last', () => {
    expect(RAVE_STRATEGIES).toEqual(['shortened_full_path', 'shortest_visible_path', 'brain_hypothesis', 'full_path']);
    const p = plan();
    expect(ok({ ...p, strategies: [...p.strategies].reverse() })).toBe(false);
    expect(ok({ ...p, strategies: [] })).toBe(false);
  });

  it('confirm_min fits within attempts', () => {
    const p = plan();
    const [first, ...rest] = p.strategies;
    expect(ok({ ...p, strategies: [{ ...first, attempts: 2, confirm_min: 3 }, ...rest] })).toBe(false);
    expect(ok({ ...p, strategies: [{ ...first, attempts: 3, confirm_min: 3 }, ...rest] })).toBe(true);
  });

  it('a brain hypothesis names its hypothesis', () => {
    const p = plan();
    const hyp = p.strategies.find((s) => s.kind === 'brain_hypothesis') as Obj;
    const others = p.strategies.filter((s) => s !== hyp);
    expect(ok({ ...p, strategies: [others[0], { ...hyp, hypothesis: null }, others[1]] })).toBe(false);
  });

  it('a visual question is for intuition leads only', () => {
    const p = plan();
    const vq = { kind: 'visual_question', question: 'Is the counter unchanged?', symptom_kind: 'change' };
    expect(ok({ ...p, conditions: [...p.conditions, vq] })).toBe(false);
    expect(ok({ ...p, oracle_layer: 'intuition', conditions: [vq] })).toBe(true);
  });

  it('every condition kind parses', () => {
    const p = plan();
    const conditions = [
      { kind: 'before_after', outcome: 'inert', region: null, description: 'the list does not change' },
      { kind: 'element_fact', target: 'the open-task counter', property: 'text', op: 'eq', value: '12' },
      { kind: 'response_time', expect: 'slow_response', slow_response_ms: 1000, grace_ms: 3000, check_ms: 250 },
    ];
    expect(ok({ ...p, conditions })).toBe(true);
    expect(RaveCondition.options.map((o) => o.shape.kind.value)).toEqual([...RAVE_CONDITION_KINDS]);
    expect(ok({ ...p, conditions: [] })).toBe(false);
    expect(ok({ ...p, conditions: [{ kind: 'smell' }] })).toBe(false);
  });

  it('the trigger knows the screen it starts from, and is marked as the trigger', () => {
    const p = plan();
    const t = p.trigger as Obj & { steps: Obj[] };
    expect(ok({ ...p, trigger: { ...t, from_screen: undefined } })).toBe(false);
    expect(ok({ ...p, trigger: { ...t, steps: t.steps.map((s) => ({ ...s, trigger: false })) } })).toBe(false);
  });

  it('reaches the agent with a replay job; assignments without it still parse', () => {
    const rave = RaveAssignment.parse({ plan: plan(), strategy: 1 });
    expect(rave.plan.strategies[rave.strategy]?.kind).toBe('shortest_visible_path');
    expect(RaveAssignment.safeParse({ plan: plan(), strategy: 9 }).success).toBe(false);
    expect(JobAssignment.shape.rave.safeParse(undefined).success).toBe(true);
    expect(JobAssignment.shape.rave.safeParse({ plan: plan(), strategy: 0 }).success).toBe(true);
  });
});
