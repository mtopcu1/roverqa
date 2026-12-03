// Records of what the engine found (docs/reference/engine-contract.md). A checker writes them, control stores them as
// sent, the agent and the dashboard read them. Some names carry `V2` from the time an older shape of the same name
// stood beside them; that shape is gone, the names stay because both sides of the wire use them.
//
// The rules these records follow:
// - I11: the key of a defect never contains the state the screen was in. The same defect seen in two states is one key.
// - I12: nothing is filtered silently. A lead below the gate is sent with `gate: held` and the reason.
// - I13: an unknown judgement counts for neither side of a verdict.
import { z } from 'zod';
import { named } from '../common.js';
import { AttemptId, ElementId, InputId, LeadId, MeasurementId, PlanId, ReportId, ScreenId, StateId } from '../ids.js';
import { InputKind, Known, Unknown, unknownRules, unknownShape } from '../model/known.js';
import { Code } from './open.js';
import { InputTarget, InputValue, MEASUREMENT_INSTRUMENTS, RECORD_TEXT_MAX } from './records.js';

const Text = z.string().min(1).max(RECORD_TEXT_MAX);
const Confidence = z.number().min(0).max(1);
const Name = z.string().min(1).max(300);
const never = (error: string) => z.never({ error }).optional();

/** An element by reference. The confidence of the id is the match score. Nobody outside the engine reads into it. */
export const ElementRefV2 = named('ElementRefV2', z.object({ element_id: Known(ElementId) }));
export type ElementRefV2 = z.infer<typeof ElementRefV2>;

// ---------------------------------------------------------------------------------------------------------------------
// Judgement

/** Points at a measurement that arrived in a report or at the end of an attempt. */
export const MeasurementRef = named('MeasurementRef', z.object({ type: z.literal('measurement'), measurement_id: MeasurementId }));
export type MeasurementRef = z.infer<typeof MeasurementRef>;

/** What one input did to the screen, in words, when the evidence is the effect and not a measurement. */
export const EffectSummary = named('EffectSummary', z.object({ type: z.literal('effect'), input_id: InputId, text: Text }));
export type EffectSummary = z.infer<typeof EffectSummary>;

/**
 * What one attempt showed about an expectation.
 * - `violated`: the expectation was broken, with the evidence.
 * - `clear`: it held.
 * - `unknown`: nobody can say, with the reason. It is an `Unknown` and counts for neither side.
 */
export const Judgement = named(
  'Judgement',
  z.discriminatedUnion('result', [
    z.object({
      result: z.literal('violated'),
      measurement: z.discriminatedUnion('type', [MeasurementRef, EffectSummary]),
      confidence: Confidence,
      reason_code: Code,
    }),
    z.object({ result: z.literal('clear'), confidence: Confidence }),
    z
      .object({ result: z.literal('unknown'), ...unknownShape, confidence: never('an unknown judgement has no confidence') })
      .superRefine(unknownRules),
  ]),
);
export type Judgement = z.infer<typeof Judgement>;

// ---------------------------------------------------------------------------------------------------------------------
// Defect key and lead

export const DEFECT_ANCHOR_TYPES = ['text_pattern', 'element', 'pair', 'screen'] as const;

/**
 * Which defect a lead is about: its class and what it is anchored to, plus the screen for a class that is per screen.
 * It has no place for a state: the same defect seen in two states of a screen is one defect (I11). Unlike other
 * records it is strict: a field it does not know, a state under any name included, is refused and not dropped, because
 * the key of the defect is made from exactly these fields.
 */
export const DefectKey = named(
  'DefectKey',
  z.strictObject({
    class: Code,
    anchor: z.strictObject({ type: z.enum(DEFECT_ANCHOR_TYPES), value: Name }),
    screen_id: ScreenId.optional(),
  }),
);
export type DefectKey = z.infer<typeof DefectKey>;

export const LEAD_ORACLES = ['rule', 'history', 'claim'] as const;

/**
 * Something that looks wrong, not checked yet. `key` is a stable hash of `defect_key` and of nothing else. Every lead
 * is sent: one below the gate has `gate: held` with the reason (I12).
 */
export const LeadV2 = named(
  'LeadV2',
  z
    .object({
      id: LeadId,
      /** Who raised it: a rule, the app compared with its own history, or a claim of the agent (then `report_id`). */
      oracle: z.enum(LEAD_ORACLES),
      defect_key: DefectKey,
      key: z.string().min(1).max(128),
      expectation: z.object({ id: Name, text: Text }),
      observed: z.object({ text: Text, measurement: MeasurementRef.optional() }),
      /** The input that caused it, the input it was seen at, and the inputs needed before. */
      trigger: z.object({ input_id: InputId, seen_at_input_id: InputId, setup: z.array(InputId) }),
      screen_id: ScreenId,
      state_id: StateId,
      confidence: Confidence,
      reason_code: Code,
      gate: z.discriminatedUnion('type', [z.object({ type: z.literal('passed') }), z.object({ type: z.literal('held'), reason: Text })]),
      sightings: z.array(z.object({ input_id: InputId, state_id: StateId })),
      report_id: ReportId.optional(),
    })
    .superRefine((lead, ctx) => {
      if (lead.defect_key.screen_id !== undefined && lead.defect_key.screen_id !== lead.screen_id)
        ctx.addIssue({
          code: 'custom',
          path: ['defect_key', 'screen_id'],
          message: 'the screen of the defect key is the screen of the lead',
        });
      if (new Set<string>([lead.state_id, ...lead.sightings.map((s) => s.state_id)]).has(lead.key))
        ctx.addIssue({ code: 'custom', path: ['key'], message: 'the key of a defect is never a screen state' });
      if (lead.oracle === 'claim' && lead.report_id === undefined)
        ctx.addIssue({ code: 'custom', path: ['report_id'], message: 'a lead from a claim names its report' });
      if (lead.oracle !== 'claim' && lead.report_id !== undefined)
        ctx.addIssue({ code: 'custom', path: ['report_id'], message: 'only a lead from a claim names a report' });
    }),
);
export type LeadV2 = z.infer<typeof LeadV2>;

/**
 * Two leads whose keys and defect keys disagree.
 * - `same_defect_other_key`: one defect key, two keys. The key depends on something else, such as the state.
 * - `same_key_other_defect`: one key, two defect keys. The key leaves a part of the defect key out.
 */
export interface KeyProblem {
  lead_id: LeadId;
  other_lead_id: LeadId;
  rule: 'same_defect_other_key' | 'same_key_other_defect';
  /** For people. */
  problem: string;
}

const sameDefect = (a: DefectKey, b: DefectKey) =>
  a.class === b.class && a.anchor.type === b.anchor.type && a.anchor.value === b.anchor.value && a.screen_id === b.screen_id;

/**
 * Checks that the key of a lead depends on its defect key and on nothing else (I11): leads with the same defect key,
 * wherever they were seen, have the same key, and leads with another defect key have another. Each lead is compared
 * with the first lead of its defect and the first lead of its key.
 */
export function keyProblems(leads: readonly LeadV2[]): KeyProblem[] {
  const firsts: LeadV2[] = [];
  const problems: KeyProblem[] = [];
  for (const lead of leads) {
    const defect = firsts.find((f) => sameDefect(f.defect_key, lead.defect_key));
    const keyed = firsts.find((f) => f.key === lead.key);
    if (defect && defect.key !== lead.key)
      problems.push({
        lead_id: lead.id,
        other_lead_id: defect.id,
        rule: 'same_defect_other_key',
        problem: `same defect key as ${defect.id}, another key`,
      });
    if (keyed && !sameDefect(keyed.defect_key, lead.defect_key))
      problems.push({
        lead_id: lead.id,
        other_lead_id: keyed.id,
        rule: 'same_key_other_defect',
        problem: `same key as ${keyed.id}, another defect key`,
      });
    if (!defect && !keyed) firsts.push(lead);
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------
// Verdict

const VerdictResult = z.discriminatedUnion('type', [
  z.object({ type: z.literal('reproduced') }),
  z.object({ type: z.literal('not_reproduced') }),
  z.object({ type: z.literal('flaky') }),
  z.object({ type: z.literal('could_not_check'), reason: Unknown }),
]);

/** What a verdict of each type needs from its attempts at the least, in words; nothing when the attempts carry it. */
function unsupported(type: z.infer<typeof VerdictResult>['type'], violated: number, clear: number): string | undefined {
  if (type === 'reproduced' && violated === 0) return 'reproduced needs a violated attempt';
  if (type === 'not_reproduced' && clear === 0) return 'not reproduced needs a clear attempt';
  if (type === 'flaky' && violated === 0) return 'flaky needs a violated attempt';
  return undefined;
}

/**
 * The result of checking a lead, with the attempts it rests on. An unknown judgement counts for neither side (I13):
 * `reproduced` and `flaky` rest on at least one violated attempt, `not_reproduced` on at least one clear one, so
 * attempts that are all unknown, or no attempts, can only give `could_not_check`. How many attempts a side needs
 * beyond that is the checker's rule, and it is the same number for both sides.
 */
export const Verdict = named(
  'Verdict',
  z
    .object({
      lead_id: LeadId,
      verdict: VerdictResult,
      attempts: z.array(z.object({ attempt_id: AttemptId, strategy: z.string().min(1).max(64), judgement: Judgement })),
    })
    .superRefine((v, ctx) => {
      const count = (result: Judgement['result']) => v.attempts.filter((a) => a.judgement.result === result).length;
      const message = unsupported(v.verdict.type, count('violated'), count('clear'));
      if (message) ctx.addIssue({ code: 'custom', path: ['verdict', 'type'], message });
      if (new Set(v.attempts.map((a) => a.attempt_id)).size !== v.attempts.length)
        ctx.addIssue({ code: 'custom', path: ['attempts'], message: 'an attempt is in a verdict once' });
    }),
);
export type Verdict = z.infer<typeof Verdict>;

// ---------------------------------------------------------------------------------------------------------------------
// Targets, plan, map

/** The name of the field that says what to do after a target. A constant, so no object literal spells a thenable. */
const THEN = 'then';

/** Something worth trying next: an element in a state of a screen, why, and what to do after it. */
export const Target = named(
  'Target',
  z.object({
    id: Name,
    screen_id: ScreenId,
    state_id: StateId,
    element: ElementRefV2,
    label: Name,
    why: z.discriminatedUnion('type', [
      z.object({ type: z.literal('untried') }),
      z.object({ type: z.literal('pair_followup'), of: InputId }),
      z.object({ type: z.literal('changed') }),
    ]),
    [THEN]: z.string().min(1).max(64).optional(),
  }),
);
export type Target = z.infer<typeof Target>;

/** The targets left. A known empty list: nothing is left. Unknown: the question cannot be answered now. */
export const Targets = named('Targets', Known(z.array(Target)));
export type Targets = z.infer<typeof Targets>;

/**
 * How to check one lead: steps in the shape of inputs, and the measurements wanted at them. `at_step` is the index of
 * a step, from 0: the measurement is taken after that step.
 */
export const VerifyPlanV2 = named(
  'VerifyPlanV2',
  z
    .object({
      plan_id: PlanId,
      lead_id: LeadId,
      strategy: z.string().min(1).max(64),
      steps: z.array(z.object({ kind: InputKind, target: InputTarget, value: InputValue.optional(), expect_state: StateId.optional() })),
      measurements_wanted: z.array(
        z.object({ instrument: z.enum(MEASUREMENT_INSTRUMENTS), question: Text, at_step: z.number().int().min(0) }),
      ),
    })
    .superRefine((plan, ctx) => {
      plan.measurements_wanted.forEach((m, i) => {
        if (m.at_step >= plan.steps.length)
          ctx.addIssue({ code: 'custom', path: ['measurements_wanted', i, 'at_step'], message: 'the plan has no such step' });
      });
    }),
);
export type VerifyPlanV2 = z.infer<typeof VerifyPlanV2>;

/**
 * The map as the engine holds it: screens with their states, the edges between states, and where the app starts. A
 * snapshot is whole: an edge or a start that names something the snapshot does not list is refused.
 */
export const MapSnapshotV2 = named(
  'MapSnapshotV2',
  z
    .object({
      screens: z.array(z.object({ id: ScreenId, name: Name, states: z.array(z.object({ id: StateId, name: Name.optional() })) })),
      edges: z.array(z.object({ from: StateId, to: StateId, via: z.object({ kind: InputKind, element: ElementRefV2.optional() }) })),
      start: Known(ScreenId),
    })
    .superRefine((map, ctx) => {
      const screens = new Set<string>();
      const states = new Set<string>();
      map.screens.forEach((screen, i) => {
        if (screens.has(screen.id)) ctx.addIssue({ code: 'custom', path: ['screens', i, 'id'], message: 'a screen is in the map once' });
        screens.add(screen.id);
        screen.states.forEach((state, j) => {
          if (states.has(state.id))
            ctx.addIssue({ code: 'custom', path: ['screens', i, 'states', j, 'id'], message: 'a state is in the map once, in one screen' });
          states.add(state.id);
        });
      });
      map.edges.forEach((edge, i) => {
        for (const end of ['from', 'to'] as const)
          if (!states.has(edge[end])) ctx.addIssue({ code: 'custom', path: ['edges', i, end], message: 'the map has no such state' });
      });
      if (map.start.known && !screens.has(map.start.value))
        ctx.addIssue({ code: 'custom', path: ['start'], message: 'the map has no such screen' });
    }),
);
export type MapSnapshotV2 = z.infer<typeof MapSnapshotV2>;
