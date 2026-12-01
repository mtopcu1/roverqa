// C5: the verification plan, how to replay a lead on a fresh app and what to measure.
import { describe, expect, it } from 'vitest';
import {
  CreatePlanRequest,
  isKnownCondition,
  JobAssignment,
  parseStrict,
  unknownKeys,
  VERIFY_CONDITION_KINDS,
  VERIFY_STRATEGIES,
  VerifyAssignment,
  type VerifyCondition,
  VerifyPlan,
} from '../src/index.js';
import { engineFixture } from './helpers/engine.js';

type Obj = Record<string, unknown>;
const plan = () => engineFixture('verify-plan') as Obj & { strategies: Obj[]; conditions: Obj[] };
const ok = (p: unknown) => VerifyPlan.safeParse(p).success;

describe('verification plan (C5)', () => {
  it('the sample plan parses strictly and round-trips', () => {
    const parsed = parseStrict(VerifyPlan, plan());
    expect(VerifyPlan.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });

  it('is lenient about unknown keys', () => {
    const newer = { ...plan(), later: true };
    expect(ok(newer)).toBe(true);
    expect(unknownKeys(VerifyPlan, newer)).toEqual([{ path: '', keys: ['later'] }]);
  });

  it('a plan without the newer fields still parses', () => {
    const p = plan();
    const { before_state: _b, ...older } = p;
    const target = { ...(p.target as Obj) };
    delete target.fresh_start;
    const trigger = { ...(p.trigger as Obj) };
    delete trigger.element;
    const limits = { ...(p.limits as Obj) };
    delete limits.max_steps;
    expect(ok({ ...older, target, trigger, limits })).toBe(true);
  });

  it('a plan request may leave the deadline to the engine; the plan always carries one', () => {
    const p = plan();
    const { deadline_at: _d, ...limits } = p.limits as Obj;
    expect(CreatePlanRequest.shape.limits.safeParse(limits).success).toBe(true);
    expect(CreatePlanRequest.shape.limits.safeParse(p.limits).success).toBe(true);
    expect(ok({ ...p, limits })).toBe(false);
  });

  it('strategy order is data: any order parses, only the unshortened full_path is last', () => {
    expect(VERIFY_STRATEGIES).toEqual(['shortened_full_path', 'shortest_visible_path', 'brain_hypothesis', 'full_path']);
    const p = plan();
    const full = p.strategies.at(-1) as Obj;
    const rest = p.strategies.slice(0, -1);
    expect(ok({ ...p, strategies: [...rest].reverse().concat(full) })).toBe(true);
    expect(ok({ ...p, strategies: [rest[1], rest[0]] })).toBe(true);
    expect(ok({ ...p, strategies: [full, ...rest] })).toBe(false);
    expect(ok({ ...p, strategies: [...rest, full, full] })).toBe(false);
    expect(ok({ ...p, strategies: [] })).toBe(false);
  });

  it('a strategy kind this build does not know parses', () => {
    const p = plan();
    const newer = { kind: 'state_snapshot', path: [], attempts: 2, confirm_min: 1, hypothesis: null };
    const parsed = VerifyPlan.parse({ ...p, strategies: [newer, ...p.strategies] });
    expect(parsed.strategies[0]?.kind).toBe('state_snapshot');
    expect(ok({ ...p, strategies: [{ ...newer, kind: 'Not A Kind' }] })).toBe(false);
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

  it('every condition kind parses, rule and action pair included', () => {
    const p = plan();
    const step = { instruction: 'Click Undo', transition_id: null, expected_screen_id: 'scr_tasks', trigger: false, role: 'step' };
    const conditions = [
      { kind: 'before_after', outcome: 'inert', region: null, description: 'the list does not change' },
      { kind: 'element_fact', target: 'the open-task counter', property: 'text', op: 'eq', value: '12' },
      { kind: 'response_time', expect: 'slow_response', slow_response_ms: 1000, grace_ms: 3000, check_ms: 250 },
      { kind: 'rule', rule_id: 'r-count', limit: null, region: null },
      { kind: 'action_pair', rule_id: 'p-undo', second: [step], relation: 'returns_to_start', description: 'undo restores the row' },
    ];
    expect(ok({ ...p, conditions })).toBe(true);
    expect(ok({ ...p, conditions: [{ ...conditions[4], second: [] }] })).toBe(false);
    expect(ok({ ...p, conditions: [] })).toBe(false);
    expect(VERIFY_CONDITION_KINDS).toContain('rule');
    expect(VERIFY_CONDITION_KINDS).toContain('action_pair');
  });

  it('a condition kind this build does not know parses and reads as unknown; a known kind with bad fields does not', () => {
    const p = plan();
    const parsed = VerifyPlan.parse({ ...p, conditions: [...p.conditions, { kind: 'audio_cue', tone: 'beep' }] });
    const last = parsed.conditions.at(-1) as VerifyCondition;
    expect(isKnownCondition(last)).toBe(false);
    expect(parsed.conditions.filter(isKnownCondition)).toHaveLength(p.conditions.length);
    expect(ok({ ...p, conditions: [{ kind: 'element_fact', target: 'x' }] })).toBe(false);
    expect(ok({ ...p, conditions: [{ kind: 'Not A Kind' }] })).toBe(false);
  });

  it('the trigger knows the screen it starts from, and is marked as the trigger', () => {
    const p = plan();
    const t = p.trigger as Obj & { steps: Obj[] };
    expect(ok({ ...p, trigger: { ...t, from_screen: undefined } })).toBe(false);
    expect(ok({ ...p, trigger: { ...t, steps: t.steps.map((s) => ({ ...s, trigger: false })) } })).toBe(false);
  });

  it('carries the before-state and the trigger element identity', () => {
    const parsed = VerifyPlan.parse(plan());
    expect(parsed.before_state?.view?.filter).toBe('analytics');
    expect(parsed.trigger.element?.match_level).toBe('same_element_same_state');
    expect(parsed.target.fresh_start).toBe('reset');
  });

  it('reaches the agent with a replay job; assignments without it still parse', () => {
    const verify = VerifyAssignment.parse({ plan: plan(), strategy: 1 });
    expect(verify.plan.strategies[verify.strategy]?.kind).toBe('shortest_visible_path');
    expect(VerifyAssignment.safeParse({ plan: plan(), strategy: 9 }).success).toBe(false);
    expect(JobAssignment.shape.verify.safeParse(undefined).success).toBe(true);
    expect(JobAssignment.shape.verify.safeParse({ plan: plan(), strategy: 0 }).success).toBe(true);
  });
});
