// C5: the verification plan (docs/reference/engine-contract.md#verification-plan). How to replay a lead on a fresh app
// and what to measure: the target app and how it starts fresh, the setup, the before-state and the trigger, the
// strategies to try, and the conditions that say "it happened again". The engine writes the plan; the agent replays it
// with the same hands that discovered the lead, one strategy per replay job (`VerifyAssignment`).
import { z } from 'zod';
import { id, named, Rect, Timestamp, Viewport } from '../common.js';
import { ReproStep, SymptomKind } from '../model/findings.js';
import { ElementIdentity, OutcomeClass } from './action-fact.js';
import { BeforeState, OracleLayer, RuleId } from './lead.js';
import { Code, EngineId, isKnown, openEnum } from './open.js';

/**
 * Ways to reach the trigger. Interchangeable: the engine picks the order (a benchmark sets its default); the only
 * fixed rule is that the unshortened `full_path`, when present, is the last resort. Known kinds:
 * - `shortened_full_path`: the recorded path with the steps that changed nothing left out;
 * - `shortest_visible_path`: the shortest route to the trigger's screen that the app shows (menus, links);
 * - `brain_hypothesis`: a path built from a hypothesis about the cause (a wait, an order of steps, a state);
 * - `full_path`: everything recorded from the fresh app to the trigger.
 *
 * Open: a newer engine may send other kinds. The agent replays any strategy the same way (its `path`), so an unknown
 * kind needs nothing from it.
 */
export const VERIFY_STRATEGIES = ['shortened_full_path', 'shortest_visible_path', 'brain_hypothesis', 'full_path'] as const;
export const VerifyStrategyKind = named('VerifyStrategyKind', openEnum(VERIFY_STRATEGIES));
export type VerifyStrategyKind = z.infer<typeof VerifyStrategyKind>;

export const VerifyStrategy = named(
  'VerifyStrategy',
  z
    .object({
      kind: VerifyStrategyKind,
      /** Steps from the fresh app (after `setup`) to the trigger's screen; the trigger itself is in `trigger`. */
      path: z.array(ReproStep),
      /** Attempts in one round, each on a fresh app. */
      attempts: z.number().int().positive(),
      /** Reproduced attempts needed for `reproduced`; fewer but at least one is `flaky`. */
      confirm_min: z.number().int().positive(),
      /** brain_hypothesis: what the path assumes. null for the other strategies. */
      hypothesis: z
        .object({ id: EngineId, summary: z.string().min(1) })
        .nullable()
        .default(null),
    })
    .superRefine((s, ctx) => {
      if (s.confirm_min > s.attempts)
        ctx.addIssue({ code: 'custom', path: ['confirm_min'], message: 'confirm_min can not exceed attempts' });
      if (s.kind === 'brain_hypothesis' && !s.hypothesis)
        ctx.addIssue({ code: 'custom', path: ['hypothesis'], message: 'a brain_hypothesis strategy names its hypothesis' });
    }),
);
export type VerifyStrategy = z.infer<typeof VerifyStrategy>;

/** How the app is made fresh for every attempt: the reset endpoint, a warm single-use app, or a restored checkpoint. */
export const FRESH_START_METHODS = ['reset', 'warm', 'restore'] as const;
export const FreshStartMethod = named('FreshStartMethod', openEnum(FRESH_START_METHODS));
export type FreshStartMethod = z.infer<typeof FreshStartMethod>;

/** What an action pair should leave behind, measured on the frames (the pair rules of the ruleset). */
export const PAIR_RELATIONS = ['returns_to_start', 'returns_to_previous_screen', 'unchanged', 'persists', 'count_increments'] as const;

/** What a replay checks to call an attempt reproduced. */
export const VERIFY_CONDITION_KINDS = ['before_after', 'element_fact', 'response_time', 'rule', 'action_pair', 'visual_question'] as const;
export type VerifyConditionKind = (typeof VERIFY_CONDITION_KINDS)[number];

const KnownCondition = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('before_after'), outcome: OutcomeClass, region: Rect.nullable(), description: z.string() }),
  z.object({
    kind: z.literal('element_fact'),
    /** Content description of the element. */
    target: z.string().min(1),
    /** Its identity, to re-find it by identity before by description. */
    element: ElementIdentity.nullable().optional(),
    property: z.enum(['visible', 'enabled', 'text', 'value', 'count']),
    op: z.enum(['eq', 'ne', 'lt', 'gt', 'contains']),
    value: z.union([z.string(), z.number(), z.boolean()]),
  }),
  z.object({
    kind: z.literal('response_time'),
    expect: z.enum(['slow_response', 'no_reaction', 'first_click']),
    slow_response_ms: z.number().int().positive(),
    grace_ms: z.number().int().nonnegative(),
    check_ms: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal('rule'),
    /** The rule the lead broke, run again on the settled after frame. */
    rule_id: RuleId,
    limit: z.object({ value: z.number(), unit: z.string().nullable() }).nullable(),
    /** Where to run it; null = the whole frame. */
    region: Rect.nullable(),
  }),
  z.object({
    kind: z.literal('action_pair'),
    rule_id: RuleId,
    /** The pair's second action, done right after the trigger. */
    second: z.array(ReproStep).min(1),
    /** What the pair should leave behind; holds = no bug. */
    relation: openEnum(PAIR_RELATIONS),
    description: z.string(),
  }),
  z.object({ kind: z.literal('visual_question'), question: z.string().min(1), symptom_kind: SymptomKind }),
]);

/**
 * A condition of a kind this build doesn't know (a newer engine's). It parses, so the plan still runs; the agent
 * can't check it, records it as not decided (`met: null`), and the attempt can't be `reproduced` on it.
 */
const OtherCondition = z.looseObject({
  kind: Code.refine((k) => !isKnown(VERIFY_CONDITION_KINDS, k), { message: 'a known condition kind with the wrong fields' }),
});

/**
 * One condition; an attempt reproduces when all of them hold.
 * - `before_after`: the trigger's before and after frames differ (or not) as the lead observed: `outcome` on `region`.
 * - `element_fact`: a fact about one element after the trigger, e.g. the counter's text `eq` "12".
 * - `response_time`: the trigger's measured response, with the settings it is measured with.
 * - `rule`: the same rule run again on the settled after frame breaks again.
 * - `action_pair`: do the pair's second action after the trigger; the relation fails again.
 * - `visual_question`: a yes/no question to the vision model ("yes" = the bug is there). Intuition leads only: a lead
 *   from a rule or from history has a measurable condition instead.
 */
export const VerifyCondition = named('VerifyCondition', z.union([KnownCondition, OtherCondition]));
export type VerifyCondition = z.infer<typeof VerifyCondition>;
export type KnownVerifyCondition = z.infer<typeof KnownCondition>;

/** True for a condition of a kind this build knows (narrows to the known shapes). */
export function isKnownCondition(c: VerifyCondition): c is KnownVerifyCondition {
  return isKnown(VERIFY_CONDITION_KINDS, c.kind);
}

const FromScreen = ReproStep.shape.from_screen.unwrap().unwrap();

export const VerifyPlan = named(
  'VerifyPlan',
  z
    .object({
      /** Engine-generated. */
      id: EngineId,
      finding_id: id('finding'),
      /** The lead this verifies; null for a suspect an agent raised. */
      lead_id: EngineId.nullable(),
      /** The oracle layer of the suspect (an agent's vision-only suspect is `intuition`). */
      oracle_layer: OracleLayer,
      /** The app to replay on. Every attempt starts on a fresh app: reset in between, nothing carried over. */
      target: z.object({
        project_id: id('project'),
        /** null: the agent's own app. */
        url: z.url().nullable(),
        reset: z.object({ url: z.url().nullable(), command: z.string().nullable() }),
        viewport: Viewport,
        /** The app version the lead was seen on; null = unknown. */
        app_version: z.string().nullable(),
        /** How the app is made fresh. Missing = `reset`. */
        fresh_start: FreshStartMethod.optional(),
      }),
      /** Done after every reset, before any strategy's path (sign-in and the like). */
      setup: z.array(ReproStep).default([]),
      /**
       * The state the app has to be in right before the trigger (screen, overlay, view state); the replay checks it
       * before the trigger, and a mismatch means the attempt did not reach the trigger. Missing: only
       * `trigger.from_screen` is checked.
       */
      before_state: BeforeState.nullable().optional(),
      trigger: z.object({
        /** The trigger's steps, every one marked `trigger`. */
        steps: z.array(ReproStep).min(1),
        /** The screen the app has to be on right before the trigger; anywhere else the attempt is inconclusive. */
        from_screen: FromScreen,
        /** The trigger's target, to re-find it by identity before by description. */
        element: ElementIdentity.nullable().optional(),
      }),
      strategies: z.array(VerifyStrategy).min(1),
      conditions: z.array(VerifyCondition).min(1),
      limits: z.object({
        /** No attempt starts after this. */
        deadline_at: Timestamp,
        /** A reproduction measured above this host load (1-minute load average per CPU) is inconclusive. */
        max_host_load: z.number().positive().nullable(),
        /** Most steps one attempt may take (path, trigger and repairs together); missing = no limit. */
        max_steps: z.number().int().positive().nullable().optional(),
      }),
      created_at: Timestamp,
    })
    .superRefine((p, ctx) => {
      const full = p.strategies.flatMap((s, i) => (s.kind === 'full_path' ? [i] : []));
      if (full.length > 1 || (full.length === 1 && full[0] !== p.strategies.length - 1))
        ctx.addIssue({ code: 'custom', path: ['strategies'], message: 'full_path at most once, and last' });
      if (p.trigger.steps.some((s) => !s.trigger))
        ctx.addIssue({ code: 'custom', path: ['trigger', 'steps'], message: 'every trigger step is marked trigger' });
      if (p.oracle_layer !== 'intuition' && p.conditions.some((c) => c.kind === 'visual_question'))
        ctx.addIssue({ code: 'custom', path: ['conditions'], message: 'visual_question is for intuition leads only' });
    }),
  'How to replay a lead on a fresh app, and what says it happened again.',
);
export type VerifyPlan = z.infer<typeof VerifyPlan>;

/** A replay job's share of a plan: run `plan.strategies[strategy]` for its attempts and report each one. */
export const VerifyAssignment = named(
  'VerifyAssignment',
  z
    .object({ plan: VerifyPlan, strategy: z.number().int().nonnegative() })
    .refine((a) => a.strategy < a.plan.strategies.length, { message: 'strategy is an index into plan.strategies', path: ['strategy'] }),
);
export type VerifyAssignment = z.infer<typeof VerifyAssignment>;
