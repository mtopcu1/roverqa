// The ruleset routes (docs/reference/engine-contract.md#ruleset): the engine's shipped rules, a project's ruleset
// settings and a trial of a user's own rule. Control stores each project's settings (Settings › Ruleset in the
// dashboard) and sends the whole set to the engine whenever it changes; the engine applies it to the leads it raises
// from then on. An engine without the `ruleset` capability gets none of these calls.
//
// A user rule is built from a few blocks: where (which screens), what (the check) and the limit it sets. A lead it
// raises is a `ruleset` lead whose `oracle.rule_id` is the user rule's id and whose `oracle.limit` is the rule's limit.
import { z } from 'zod';
import { ImageRef, id, named, Timestamp } from '../common.js';
import { Lead, RuleId } from './lead.js';
import { openEnum } from './open.js';
import type { EngineRouteDef } from './routes.js';
import { ENGINE_API_PREFIX } from './service.js';

const e = (p: string) => `${ENGINE_API_PREFIX}${p}`;
const project = id('project');

/** The groups the shipped rules come in, in the order they are shown. Open: a newer engine may add groups. */
export const RULE_GROUPS = ['screen', 'layout', 'timing', 'consistency', 'action_pairs'] as const;
export const RuleGroup = named('RuleGroup', openEnum(RULE_GROUPS));
export type RuleGroup = z.infer<typeof RuleGroup>;

/** One rule the engine ships with. Users can switch it off for a project, never change it. */
export const ShippedRule = named(
  'ShippedRule',
  z.object({
    id: RuleId,
    group: RuleGroup,
    /** A few words ("Counter matches the list"). */
    name: z.string().min(1).max(120),
    /** One or two short sentences: what the rule checks, in plain words. */
    description: z.string().max(500),
    /** Whether the rule is on for a project that never switched it. */
    enabled_by_default: z.boolean().default(true),
  }),
);
export type ShippedRule = z.infer<typeof ShippedRule>;

/** The engine's shipped rules for a project (GET /ruleset). */
export const EngineRuleset = named('EngineRuleset', z.object({ rules: z.array(ShippedRule).max(500) }));
export type EngineRuleset = z.infer<typeof EngineRuleset>;

/** A user rule's id starts with this, so it never takes a shipped rule's id. */
export const USER_RULE_ID_PREFIX = 'u-';
export const UserRuleId = RuleId.refine((v) => v.startsWith(USER_RULE_ID_PREFIX), {
  message: `a user rule id starts with ${USER_RULE_ID_PREFIX}`,
});

/**
 * Where a user rule applies:
 * - `any`: every screen;
 * - `screens`: these screens of control's map;
 * - `name_contains`: screens whose name holds this text (any case), so screens found later count too.
 */
export const RuleWhere = named(
  'RuleWhere',
  z.discriminatedUnion('match', [
    z.object({ match: z.literal('any') }),
    z.object({ match: z.literal('screens'), screen_ids: z.array(id('screen')).min(1).max(50) }),
    z.object({ match: z.literal('name_contains'), text: z.string().trim().min(1).max(120) }),
  ]),
);
export type RuleWhere = z.infer<typeof RuleWhere>;

/** How a counted number compares to the limit: the rule is broken when the comparison is false. */
export const COUNT_OPS = ['lt', 'lte', 'eq', 'gte', 'gt'] as const;
export const CountOp = z.enum(COUNT_OPS);
export type CountOp = z.infer<typeof CountOp>;

const Text = z.string().trim().min(1).max(200);

/**
 * What a user rule checks after an action on a screen it applies to:
 * - `text_present` / `text_absent`: the screen shows (or never shows) this text;
 * - `count`: the number of `subject` (plain words: "rows in the task list") compares to the limit by `op`;
 * - `element_visible`: this element (plain words: "the Save button") is visible;
 * - `response_time`: the action's effect shows within the limit (milliseconds).
 */
export const RuleCheck = named(
  'RuleCheck',
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('text_present'), text: Text }),
    z.object({ kind: z.literal('text_absent'), text: Text }),
    z.object({ kind: z.literal('count'), subject: Text, op: CountOp }),
    z.object({ kind: z.literal('element_visible'), element: Text }),
    z.object({ kind: z.literal('response_time') }),
  ]),
);
export type RuleCheck = z.infer<typeof RuleCheck>;
export type RuleCheckKind = RuleCheck['kind'];

/** The checks that take a limit; the others take none. */
export const LIMITED_CHECKS: readonly RuleCheckKind[] = ['count', 'response_time'];

/** The limit a rule sets, as a ruleset lead's `oracle.limit` carries it. */
export const RuleLimit = named('RuleLimit', z.object({ value: z.number().finite(), unit: z.string().max(16).nullable() }));
export type RuleLimit = z.infer<typeof RuleLimit>;

/** Longest response-time limit a rule can set: 10 minutes. */
export const RULE_MAX_RESPONSE_MS = 600_000;

/** A project's own rule. */
export const UserRule = named(
  'UserRule',
  z
    .object({
      id: UserRuleId,
      /** A few words, shown in the list and on the leads it raises. */
      name: z.string().trim().min(1).max(80),
      /** Off: kept, but the engine doesn't check it. */
      enabled: z.boolean().default(true),
      where: RuleWhere,
      what: RuleCheck,
      /** `count`: the number to compare with (unit null). `response_time`: milliseconds (unit `ms`). Others: null. */
      limit: RuleLimit.nullable().default(null),
    })
    .superRefine((r, ctx) => {
      const limited = LIMITED_CHECKS.includes(r.what.kind);
      if (limited && r.limit === null) ctx.addIssue({ code: 'custom', path: ['limit'], message: `a ${r.what.kind} rule needs a limit` });
      if (!limited && r.limit !== null) ctx.addIssue({ code: 'custom', path: ['limit'], message: `a ${r.what.kind} rule takes no limit` });
      if (!r.limit) return;
      if (r.what.kind === 'count' && (!Number.isInteger(r.limit.value) || r.limit.value < 0 || r.limit.unit !== null))
        ctx.addIssue({ code: 'custom', path: ['limit'], message: 'a count limit is a whole number of 0 or more, without a unit' });
      if (
        r.what.kind === 'response_time' &&
        (!Number.isInteger(r.limit.value) || r.limit.value < 1 || r.limit.value > RULE_MAX_RESPONSE_MS || r.limit.unit !== 'ms')
      )
        ctx.addIssue({ code: 'custom', path: ['limit'], message: `a response time limit is 1 to ${RULE_MAX_RESPONSE_MS} ms` });
    }),
  "A project's own rule: where it applies, what it checks and the limit it sets.",
);
export type UserRule = z.infer<typeof UserRule>;

/** The intuition judge: a yes/no visual judgement where no rule and no history applies. Off by default. */
export const IntuitionSettings = named(
  'IntuitionSettings',
  z.object({
    enabled: z.boolean().default(false),
    /** "How this app should behave", in the user's words: what the judge holds the app to. */
    app_behaviour: z.string().max(4000).default(''),
  }),
);
export type IntuitionSettings = z.infer<typeof IntuitionSettings>;

/** Most user rules a project can have. */
export const MAX_USER_RULES = 100;

/** The parts of a ruleset a user sets: switched-off shipped rules, own rules, the intuition judge. */
export const RulesetChoices = z.object({
  /** Shipped rules switched off for this project. A rule's default applies to every id not listed here or in `enabled_rules`. */
  disabled_rules: z.array(RuleId).max(500).default([]),
  /** Shipped rules switched on although they are off by default. */
  enabled_rules: z.array(RuleId).max(500).default([]),
  user_rules: z.array(UserRule).max(MAX_USER_RULES).default([]),
  intuition: IntuitionSettings.default({ enabled: false, app_behaviour: '' }),
});

/** Refinements every ruleset choice set keeps: unique user rule ids, and a shipped rule never both on and off. */
export function checkRulesetChoices(
  c: Pick<z.infer<typeof RulesetChoices>, 'disabled_rules' | 'enabled_rules' | 'user_rules'>,
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  c.user_rules.forEach((r, i) => {
    if (seen.has(r.id)) ctx.addIssue({ code: 'custom', path: ['user_rules', i, 'id'], message: `rule id ${r.id} is used twice` });
    seen.add(r.id);
  });
  const off = new Set(c.disabled_rules);
  c.enabled_rules.forEach((r, i) => {
    if (off.has(r)) ctx.addIssue({ code: 'custom', path: ['enabled_rules', i], message: `rule ${r} is both on and off` });
  });
}

/**
 * A project's ruleset settings as control sends them (PUT /ruleset/settings): always the whole set. `version` grows
 * with every change in control; the engine keeps the highest it was sent and ignores an older one, so a retried or
 * late call never undoes a newer change.
 */
export const RulesetSettings = named(
  'RulesetSettings',
  RulesetChoices.extend({
    project_id: project,
    version: z.number().int().positive(),
    updated_at: Timestamp,
  }).superRefine(checkRulesetChoices),
  "A project's ruleset settings: shipped rules switched on or off, its own rules and the intuition judge.",
);
export type RulesetSettings = z.infer<typeof RulesetSettings>;

/** The version the engine holds after the call: the one sent, or a newer one it already had. */
export const RulesetSettingsAck = named('RulesetSettingsAck', z.object({ project_id: project, version: z.number().int().positive() }));
export type RulesetSettingsAck = z.infer<typeof RulesetSettingsAck>;

/** Sessions one trial checks at most. */
export const RULE_TEST_MAX_SESSIONS = 1000;
/** Hits a trial answers with at most; `hits` still counts all of them. */
export const RULE_TEST_MAX_SAMPLES = 20;

/** Try a user rule on the facts of these sessions (a project's last run), without saving it or raising leads. */
export const RuleTestRequest = named(
  'RuleTestRequest',
  z.object({
    project_id: project,
    rule: UserRule,
    session_ids: z.array(id('session')).min(1).max(RULE_TEST_MAX_SESSIONS),
  }),
);
export type RuleTestRequest = z.infer<typeof RuleTestRequest>;

/** One action the rule would have raised a lead on: where, what was observed, and a frame that shows it. */
export const RuleTestHit = named(
  'RuleTestHit',
  z.object({
    fact_id: id('actionFact'),
    screen_id: id('screen').nullable(),
    screen_name: z.string().nullable(),
    observed: Lead.shape.observed,
    frame: ImageRef.nullable(),
  }),
);
export type RuleTestHit = z.infer<typeof RuleTestHit>;

/** What a trial found: how many actions it checked (on screens the rule applies to), how many broke it, and samples. */
export const RuleTestResult = named(
  'RuleTestResult',
  z
    .object({
      checked: z.number().int().nonnegative(),
      hits: z.number().int().nonnegative(),
      samples: z.array(RuleTestHit).max(RULE_TEST_MAX_SAMPLES),
    })
    .refine((r) => r.hits <= r.checked && r.samples.length <= r.hits, {
      message: 'hits are at most the actions checked, samples at most the hits',
      path: ['hits'],
    }),
);
export type RuleTestResult = z.infer<typeof RuleTestResult>;

export const ENGINE_RULESET_ROUTES = [
  {
    method: 'get',
    path: e('/ruleset'),
    operationId: 'engineShippedRules',
    summary: "The shipped rules, for a project's settings",
    tag: 'engine',
    query: z.object({ project_id: project }),
    response: EngineRuleset,
  },
  {
    method: 'put',
    path: e('/ruleset/settings'),
    operationId: 'enginePutRulesetSettings',
    summary: "Replace a project's ruleset settings",
    tag: 'engine',
    body: RulesetSettings,
    response: RulesetSettingsAck,
  },
  {
    method: 'post',
    path: e('/ruleset/test'),
    operationId: 'engineTestRule',
    summary: "Try a user rule on a run's facts",
    tag: 'engine',
    body: RuleTestRequest,
    response: RuleTestResult,
  },
] as const satisfies readonly EngineRouteDef[];
