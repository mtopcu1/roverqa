// A project's ruleset as the API shows it (Settings › Ruleset): the engine's shipped rules with their switch and how
// they have done, the project's own rules, the intuition judge, and whether the engine has the latest settings.
import { z } from 'zod';
import { id, named, Timestamp } from '../common.js';
import { RuleId } from '../engine/ruleset.js';
import { checkRulesetChoices, IntuitionSettings, RulesetChoices, RuleTestResult, ShippedRule, UserRule } from '../engine/ruleset.js';

/** A rule is flagged noisy once this share (or more) of its judged hits were false alarms. */
export const NOISY_FALSE_ALARM_RATE = 0.5;

/**
 * How a rule has done in this project, from the leads control pulled:
 * - `hits`: leads it raised;
 * - `confirmed`: hits verification reproduced (or a user confirmed);
 * - `false_alarms`: hits verification did not reproduce, or that were rejected or dismissed;
 * - `false_alarm_rate`: false alarms of the judged hits (confirmed + false alarms); null while none is judged.
 */
export const RuleStats = named(
  'RuleStats',
  z.object({
    hits: z.number().int().nonnegative(),
    confirmed: z.number().int().nonnegative(),
    false_alarms: z.number().int().nonnegative(),
    false_alarm_rate: z.number().min(0).max(1).nullable(),
    /** `false_alarm_rate` is NOISY_FALSE_ALARM_RATE or more. */
    noisy: z.boolean(),
  }),
);
export type RuleStats = z.infer<typeof RuleStats>;

/** Stats from the three counts. */
export function ruleStats(hits: number, confirmed: number, falseAlarms: number): RuleStats {
  const judged = confirmed + falseAlarms;
  const rate = judged > 0 ? falseAlarms / judged : null;
  return { hits, confirmed, false_alarms: falseAlarms, false_alarm_rate: rate, noisy: rate !== null && rate >= NOISY_FALSE_ALARM_RATE };
}

export const ShippedRuleView = named('ShippedRuleView', ShippedRule.extend({ enabled: z.boolean(), stats: RuleStats }));
export type ShippedRuleView = z.infer<typeof ShippedRuleView>;

export const UserRuleView = named('UserRuleView', z.object({ rule: UserRule, stats: RuleStats }));
export type UserRuleView = z.infer<typeof UserRuleView>;

/**
 * Whether the engine has the project's latest ruleset settings:
 * - `synced`: it holds `version`;
 * - `pending`: not sent yet (just saved, or the engine doesn't take ruleset settings: `error` says so);
 * - `failed`: the last try failed (`error`); control tries again on its own;
 * - `no_engine`: no engine is enabled; the settings are kept for when one is.
 */
export const RULESET_SYNC_STATES = ['synced', 'pending', 'failed', 'no_engine'] as const;
export const RulesetSync = named(
  'RulesetSync',
  z.object({
    state: z.enum(RULESET_SYNC_STATES),
    /** The version the engine confirmed last; null before the first. */
    engine_version: z.number().int().positive().nullable(),
    attempts: z.number().int().nonnegative(),
    error: z.string().nullable(),
    last_tried_at: Timestamp.nullable(),
  }),
);
export type RulesetSync = z.infer<typeof RulesetSync>;

export const ProjectRuleset = named(
  'ProjectRuleset',
  z.object({
    project_id: id('project'),
    /** Grows with every saved change; send it back as `base_version` to save. 0 = never saved. */
    version: z.number().int().nonnegative(),
    updated_at: Timestamp.nullable(),
    /** The engine's shipped rules in group order; empty while the engine can't be asked (`shipped_error`). */
    shipped: z.array(ShippedRuleView),
    /** Why the shipped rules are missing; null when they are listed. */
    shipped_error: z.string().nullable(),
    /** The switches as saved, also for rules the engine doesn't list now: send them back with a save. */
    disabled_rules: z.array(RuleId),
    enabled_rules: z.array(RuleId),
    user_rules: z.array(UserRuleView),
    intuition: IntuitionSettings,
    sync: RulesetSync,
    /** "Test on last run" works: the engine tries rules, and the project has a run with sessions. */
    can_test: z.boolean(),
    /** Why a rule can't be tried now; null when it can. */
    test_unavailable: z.string().nullable(),
  }),
  "A project's ruleset: shipped rules and their switch, its own rules with their hits, and the intuition judge.",
);
export type ProjectRuleset = z.infer<typeof ProjectRuleset>;

/**
 * Save a project's ruleset choices: always the whole set. `base_version` is the version the edit started from;
 * a save over a newer version is refused (409) so two editors don't undo each other.
 */
export const UpdateRulesetRequest = named(
  'UpdateRulesetRequest',
  RulesetChoices.extend({ base_version: z.number().int().nonnegative() }).superRefine(checkRulesetChoices),
);
export type UpdateRulesetRequest = z.infer<typeof UpdateRulesetRequest>;

/** Try a rule (saved or not) on the project's last run. */
export const TestRuleRequest = named('TestRuleRequest', z.object({ rule: UserRule }));
export type TestRuleRequest = z.infer<typeof TestRuleRequest>;

/** A trial's result, with the run it was tried on. */
export const TestRuleResponse = named('TestRuleResponse', z.object({ run_id: id('run'), result: RuleTestResult }));
export type TestRuleResponse = z.infer<typeof TestRuleResponse>;
