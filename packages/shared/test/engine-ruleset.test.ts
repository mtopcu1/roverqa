// The ruleset contract: the engine's shipped rules, a project's ruleset settings (switched rules, own rules, the
// intuition judge), a trial of a user rule, and the API's view of it with per-rule stats.
import { describe, expect, it } from 'vitest';
import {
  buildEngineOpenApi,
  ENGINE_API_PREFIX,
  ENGINE_MAP_ROUTES_V2,
  ENGINE_ROUTES,
  ENGINE_RULESET_ROUTES,
  EngineRuleset,
  NOISY_FALSE_ALARM_RATE,
  ProjectRuleset,
  RULE_GROUPS,
  RULE_MAX_RESPONSE_MS,
  RulesetSettings,
  RuleTestRequest,
  RuleTestResult,
  ruleStats,
  TestRuleResponse,
  UpdateRulesetRequest,
  UserRule,
} from '../src/index.js';
import { engineFixture } from './helpers/engine.js';

type Obj = Record<string, unknown>;
const settings = () => engineFixture('ruleset-settings') as Obj & { user_rules: Obj[] };
const rule = (over: Obj = {}) => ({ ...settings().user_rules[0], ...over });

describe('ruleset routes', () => {
  it('live under the engine prefix with ids of their own, and are in engine-openapi.json', () => {
    const others = new Set<string>([...ENGINE_ROUTES, ...ENGINE_MAP_ROUTES_V2].map((r) => r.operationId));
    const doc = buildEngineOpenApi() as { paths: Record<string, unknown>; components: { schemas: Record<string, unknown> } };
    for (const r of ENGINE_RULESET_ROUTES) {
      expect(others.has(r.operationId), r.operationId).toBe(false);
      expect(r.path.startsWith(`${ENGINE_API_PREFIX}/ruleset`), r.path).toBe(true);
      expect(doc.paths[r.path], r.path).toBeDefined();
    }
    expect(Object.keys(doc.components.schemas)).toEqual(
      // Bodies are in input io: their `…Input` twins.
      expect.arrayContaining(['EngineRuleset', 'RulesetSettingsInput', 'RulesetSettingsAck', 'RuleTestRequestInput', 'RuleTestResult']),
    );
  });
});

describe('shipped rules', () => {
  it('the sample parses, in the known groups; a newer group parses too', () => {
    const r = EngineRuleset.parse(engineFixture('engine-ruleset'));
    expect(new Set(r.rules.map((x) => x.group))).toEqual(new Set(RULE_GROUPS));
    const first = (engineFixture('engine-ruleset') as { rules: Obj[] }).rules[0]!;
    expect(EngineRuleset.safeParse({ rules: [{ ...first, group: 'accessibility' }] }).success).toBe(true);
    expect(EngineRuleset.safeParse({ rules: [{ ...first, group: 'Not A Code' }] }).success).toBe(false);
  });

  it('a rule missing enabled_by_default is on by default', () => {
    const { enabled_by_default: _, ...first } = (engineFixture('engine-ruleset') as { rules: Obj[] }).rules[0]!;
    expect(EngineRuleset.parse({ rules: [first] }).rules[0]?.enabled_by_default).toBe(true);
  });
});

describe('user rules', () => {
  it('the sample settings parse', () => {
    const s = RulesetSettings.parse(settings());
    expect(s.user_rules.map((r) => r.what.kind)).toEqual(['response_time', 'text_absent', 'count']);
    expect(s.intuition.enabled).toBe(true);
  });

  it('a user rule id starts with u-, so it never takes a shipped id', () => {
    expect(UserRule.safeParse(rule({ id: 'r-count' })).success).toBe(false);
    expect(UserRule.safeParse(rule({ id: 'u-' })).success).toBe(true);
  });

  it('count and response time need a limit; the others take none', () => {
    expect(UserRule.safeParse(rule({ limit: null })).success).toBe(false);
    const text = { what: { kind: 'text_present', text: 'Saved' } };
    expect(UserRule.safeParse(rule({ ...text, limit: null })).success).toBe(true);
    expect(UserRule.safeParse(rule({ ...text, limit: { value: 1, unit: null } })).success).toBe(false);
    expect(UserRule.parse(rule({ ...text, limit: undefined })).limit).toBeNull();
  });

  it('a response time limit is whole milliseconds, at most 10 minutes', () => {
    const ms = (value: number, unit: string | null = 'ms') => UserRule.safeParse(rule({ limit: { value, unit } })).success;
    expect(ms(1)).toBe(true);
    expect(ms(RULE_MAX_RESPONSE_MS)).toBe(true);
    expect(ms(RULE_MAX_RESPONSE_MS + 1)).toBe(false);
    expect(ms(0)).toBe(false);
    expect(ms(1.5)).toBe(false);
    expect(ms(100, 's')).toBe(false);
  });

  it('a count limit is a whole number of 0 or more, compared by a known op', () => {
    const count = (value: number, op = 'lte') =>
      UserRule.safeParse(rule({ what: { kind: 'count', subject: 'rows', op }, limit: { value, unit: null } })).success;
    expect(count(0)).toBe(true);
    expect(count(-1)).toBe(false);
    expect(count(2.5)).toBe(false);
    expect(count(3, 'ne')).toBe(false);
  });

  it('where: any screen, listed screens or a name; blank text is refused', () => {
    expect(UserRule.safeParse(rule({ where: { match: 'screens', screen_ids: [] } })).success).toBe(false);
    expect(UserRule.safeParse(rule({ where: { match: 'name_contains', text: '   ' } })).success).toBe(false);
    expect(UserRule.safeParse(rule({ what: { kind: 'element_visible', element: '' }, limit: null })).success).toBe(false);
  });

  it('settings refuse a user rule id used twice and a shipped rule both on and off', () => {
    const s = settings();
    expect(RulesetSettings.safeParse({ ...s, user_rules: [s.user_rules[0], s.user_rules[0]] }).success).toBe(false);
    expect(RulesetSettings.safeParse({ ...s, enabled_rules: ['l-overlap'] }).success).toBe(false);
  });

  it('intuition is off with no text by default', () => {
    const { intuition: _, ...rest } = settings();
    expect(RulesetSettings.parse(rest).intuition).toEqual({ enabled: false, app_behaviour: '' });
  });
});

describe('trying a rule', () => {
  it('the sample result parses; hits never exceed the actions checked', () => {
    const r = engineFixture('rule-test-result') as Obj;
    expect(RuleTestResult.parse(r).hits).toBe(2);
    expect(RuleTestResult.safeParse({ ...r, checked: 1 }).success).toBe(false);
    expect(TestRuleResponse.parse({ run_id: 'run_abc12', result: r }).result.checked).toBe(42);
  });

  it('a trial names at least one session', () => {
    expect(RuleTestRequest.safeParse({ project_id: 'prj_taskboard', rule: rule(), session_ids: [] }).success).toBe(false);
  });
});

describe('the API view', () => {
  it('a rule is noisy once half its judged hits or more were false alarms; unjudged is not noisy', () => {
    expect(ruleStats(0, 0, 0)).toEqual({ hits: 0, confirmed: 0, false_alarms: 0, false_alarm_rate: null, noisy: false });
    expect(ruleStats(9, 1, 1).noisy).toBe(true);
    expect(ruleStats(9, 2, 1)).toMatchObject({ false_alarm_rate: 1 / 3, noisy: false });
    expect(ruleStats(4, 0, 4).false_alarm_rate).toBe(1);
    expect(NOISY_FALSE_ALARM_RATE).toBe(0.5);
  });

  it('a save carries the version it started from; defaults fill the rest', () => {
    expect(UpdateRulesetRequest.parse({ base_version: 0 })).toEqual({
      base_version: 0,
      disabled_rules: [],
      enabled_rules: [],
      user_rules: [],
      intuition: { enabled: false, app_behaviour: '' },
    });
    expect(UpdateRulesetRequest.safeParse({}).success).toBe(false);
  });

  it('a project ruleset parses with the engine missing', () => {
    const view = {
      project_id: 'prj_taskboard',
      version: 0,
      updated_at: null,
      shipped: [],
      shipped_error: 'no engine is enabled',
      disabled_rules: ['l-overlap'],
      enabled_rules: [],
      user_rules: [],
      intuition: { enabled: false, app_behaviour: '' },
      sync: { state: 'no_engine', engine_version: null, attempts: 0, error: null, last_tried_at: null },
      can_test: false,
      test_unavailable: 'no engine is enabled',
    };
    expect(ProjectRuleset.parse(view)).toEqual(view);
  });
});
