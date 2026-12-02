// Fixture ruleset (Settings › Ruleset): the contract's sample shipped rules and project settings, with per-rule stats
// as control derives them from the leads it stored, served and changed in memory the way control answers
// getProjectRuleset, updateProjectRuleset and testProjectRule.
import {
  EngineRuleset,
  type ProjectRuleset,
  RULE_GROUPS,
  type RuleStats,
  RulesetChoices,
  RulesetSettings,
  RuleTestResult,
  type Run,
  ruleStats,
  UpdateRulesetRequest,
} from '@roverqa/shared';
import shippedSample from '@roverqa/shared/fixtures/engine/engine-ruleset.json';
import testSample from '@roverqa/shared/fixtures/engine/rule-test-result.json';
import settingsSample from '@roverqa/shared/fixtures/engine/ruleset-settings.json';
import { ApiRequestError } from './api.js';
import type { FixtureHandlers } from './fixture-serve.js';

/** Hits, confirmed and false alarms per rule: one noisy shipped rule and one noisy own rule. */
const STATS: Record<string, [number, number, number]> = {
  's-error-text': [5, 3, 1],
  'l-overlap': [9, 2, 5],
  't-response': [3, 1, 0],
  'r-count': [12, 4, 1],
  'p-undo': [2, 0, 0],
  'u-checkout-fast': [4, 3, 1],
  'u-no-undefined': [2, 1, 1],
};
const statsOf = (id: string): RuleStats => ruleStats(...(STATS[id] ?? [0, 0, 0]));

/** `runs`: the replay's runs; a rule is tried on the latest. */
export function fixtureRuleset(projectId: () => string, runs: () => readonly Run[], now: () => number): FixtureHandlers {
  const lastRunId = () => [...runs()].sort((a, b) => b.created_at.localeCompare(a.created_at))[0]?.id ?? 'run_none';
  const order = new Map<string, number>(RULE_GROUPS.map((g, i) => [g, i]));
  const rank = (g: string) => order.get(g) ?? RULE_GROUPS.length;
  const shipped = EngineRuleset.parse(shippedSample).rules.sort((a, b) => rank(a.group) - rank(b.group));
  const { project_id: _p, version: v, updated_at: u, ...sample } = RulesetSettings.parse(settingsSample);
  let choices = RulesetChoices.parse(sample);
  let version = v;
  let updatedAt: string | null = u;
  const view = (): ProjectRuleset => {
    const off = new Set(choices.disabled_rules);
    const on = new Set(choices.enabled_rules);
    return {
      project_id: projectId(),
      version,
      updated_at: updatedAt,
      shipped: shipped.map((r) => ({ ...r, enabled: on.has(r.id) || (!off.has(r.id) && r.enabled_by_default), stats: statsOf(r.id) })),
      shipped_error: null,
      disabled_rules: choices.disabled_rules,
      enabled_rules: choices.enabled_rules,
      user_rules: choices.user_rules.map((rule) => ({ rule, stats: statsOf(rule.id) })),
      intuition: choices.intuition,
      sync: { state: 'synced', engine_version: version, attempts: 1, error: null, last_tried_at: updatedAt },
      can_test: true,
      test_unavailable: null,
    };
  };
  return {
    getProjectRuleset: () => view(),
    updateProjectRuleset: (a) => {
      const { base_version, ...rest } = UpdateRulesetRequest.parse(a.body);
      if (base_version !== version)
        throw new ApiRequestError(
          409,
          'conflict',
          `the ruleset changed since you opened it (now version ${version}): reload and make the change again`,
        );
      choices = RulesetChoices.parse(rest);
      version++;
      updatedAt = new Date(now()).toISOString();
      return view();
    },
    testProjectRule: () => ({ run_id: lastRunId(), result: RuleTestResult.parse(testSample) }),
  };
}
