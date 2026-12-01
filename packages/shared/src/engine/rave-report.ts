// C6: the RAVE report (docs/reference/engine-contract.md#rave-report). The verdict of verifying one lead, with the
// round of attempts that decided it, the shortest steps that reproduce, the log of strategies tried and what the issue
// should show. Each attempt reaches control from the agent as a durable `rave.attempt` frame (protocol.ts).
//
// The schema holds the rule that a broken path or a lost job is never "not reproduced": `not_reproduced` needs every
// planned attempt of the round, each of which reached the trigger and saw no symptom. Anything less is `inconclusive`.
import { z } from 'zod';
import { ImageRef, id, named, Timestamp } from '../common.js';
import { ReproStep } from '../model/findings.js';
import { RAVE_CONDITION_KINDS, RaveStrategyKind } from './rave-plan.js';

export const RAVE_VERDICTS = ['reproduced', 'flaky', 'not_reproduced', 'inconclusive'] as const;
export const RaveVerdict = named('RaveVerdict', z.enum(RAVE_VERDICTS));
export type RaveVerdict = z.infer<typeof RaveVerdict>;

/**
 * Why, as a code. `confirmed` goes with reproduced, `partial` with flaky, `symptom_absent` with not_reproduced; the
 * rest are the reasons a replay could not decide: the path broke, the app was on another screen before the trigger,
 * the job was lost, the host was too busy to measure, the deadline passed, the app didn't come up, the measurement and
 * the vision check disagreed, or an error.
 */
export const RAVE_REASON_CODES = [
  'confirmed',
  'partial',
  'symptom_absent',
  'path_broken',
  'wrong_screen',
  'job_lost',
  'host_busy',
  'deadline',
  'app_unavailable',
  'conflict',
  'error',
] as const;
export const RaveReasonCode = named('RaveReasonCode', z.enum(RAVE_REASON_CODES));
export type RaveReasonCode = z.infer<typeof RaveReasonCode>;

const VERDICT_CODE: Partial<Record<RaveVerdict, RaveReasonCode>> = {
  reproduced: 'confirmed',
  flaky: 'partial',
  not_reproduced: 'symptom_absent',
};
const DECIDED_CODES = new Set<RaveReasonCode>(Object.values(VERDICT_CODE));

/** One condition of the plan, checked on one attempt. `met` null = could not tell (counts as not met). */
export const RaveConditionResult = named(
  'RaveConditionResult',
  z.object({
    kind: z.enum(RAVE_CONDITION_KINDS),
    met: z.boolean().nullable(),
    detail: z.string().nullable(),
    /** The value checked: a response time in ms, an element's text, the vision answer. */
    measured: z.union([z.number(), z.string(), z.boolean()]).nullable(),
  }),
);
export type RaveConditionResult = z.infer<typeof RaveConditionResult>;

export const RaveAttempt = named(
  'RaveAttempt',
  z
    .object({
      plan_id: id('ravePlan'),
      finding_id: id('finding'),
      job_id: id('job'),
      /** Index into the plan's strategies, and its kind. */
      strategy: z.number().int().nonnegative(),
      strategy_kind: RaveStrategyKind,
      /** 0-based within the round. */
      index: z.number().int().nonnegative(),
      started_at: Timestamp,
      ended_at: Timestamp,
      /** The app was on the trigger's `from_screen` and the trigger was performed. */
      reached_trigger: z.boolean(),
      outcome: z.enum(['reproduced', 'not_reproduced', 'inconclusive']),
      /** Inconclusive attempts: why, as a code and in words. */
      reason_code: RaveReasonCode.nullable(),
      reason: z.string().nullable(),
      observed: z.object({
        conditions: z.array(RaveConditionResult),
        /** The trigger's action fact. */
        fact_id: id('actionFact').nullable().optional(),
      }),
      /** Frames before and after the trigger, and any others the conditions looked at. */
      evidence: z.object({ before: ImageRef.nullable(), after: ImageRef.nullable(), frames: z.array(ImageRef).default([]) }),
      /** 1-minute load average per CPU while measuring. */
      host_load: z.number().nonnegative().nullable(),
    })
    .superRefine((a, ctx) => {
      if (a.outcome !== 'inconclusive' && !a.reached_trigger)
        ctx.addIssue({ code: 'custom', path: ['outcome'], message: 'an attempt that never reached the trigger is inconclusive' });
      if (a.outcome === 'inconclusive' && (a.reason_code === null || DECIDED_CODES.has(a.reason_code)))
        ctx.addIssue({ code: 'custom', path: ['reason_code'], message: 'an inconclusive attempt says why it could not decide' });
      const met = a.observed.conditions.map((c) => c.met);
      if (a.outcome === 'reproduced' && (met.length === 0 || met.some((m) => m !== true)))
        ctx.addIssue({ code: 'custom', path: ['observed', 'conditions'], message: 'a reproduced attempt met every condition' });
      if (a.outcome === 'not_reproduced' && !met.includes(false))
        ctx.addIssue({
          code: 'custom',
          path: ['observed', 'conditions'],
          message: 'a not_reproduced attempt has a condition seen not met',
        });
    }),
  'One replay attempt of a RAVE plan, on a fresh app.',
);
export type RaveAttempt = z.infer<typeof RaveAttempt>;

/** What the issue shows: which path, and the frames in display order. */
export const RaveEvidencePlan = named(
  'RaveEvidencePlan',
  z.object({
    /** The one path the issue and the PDF show. */
    show_path: z.enum(['shortest', 'full']),
    images: z.array(
      z.object({
        image: ImageRef,
        caption: z.string(),
        role: z.enum(['symptom', 'symptom_before', 'repro', 'step', 'timing']),
        /** step shots: 0-based index into the shown path. */
        step: z.number().int().nonnegative().nullable(),
      }),
    ),
  }),
);
export type RaveEvidencePlan = z.infer<typeof RaveEvidencePlan>;

/** One strategy round that ran, in order: the hypothesis log. */
export const RaveRoundLog = named(
  'RaveRoundLog',
  z.object({
    strategy: z.number().int().nonnegative(),
    kind: RaveStrategyKind,
    hypothesis_id: id('hypothesis').nullable(),
    summary: z.string().nullable(),
    attempts: z.number().int().nonnegative(),
    reproduced: z.number().int().nonnegative(),
    verdict: RaveVerdict,
    note: z.string().nullable(),
  }),
);
export type RaveRoundLog = z.infer<typeof RaveRoundLog>;

export const RaveReport = named(
  'RaveReport',
  z
    .object({
      plan_id: id('ravePlan'),
      finding_id: id('finding'),
      verdict: RaveVerdict,
      reason_code: RaveReasonCode,
      /** One line for people. */
      reason: z.string().min(1),
      /** The strategy whose round reproduced (reproduced, flaky); null otherwise. */
      winning_strategy: z.object({ index: z.number().int().nonnegative(), kind: RaveStrategyKind }).nullable(),
      /** The shortest steps that reproduce, from the fresh app: setup, path, trigger. [] when nothing reproduced. */
      shortest_steps: z.array(ReproStep),
      /** The round that decided the verdict; null when none ran (a job lost before its first attempt). */
      round: z
        .object({
          strategy: z.number().int().nonnegative(),
          kind: RaveStrategyKind,
          attempts_planned: z.number().int().positive(),
          confirm_min: z.number().int().positive(),
        })
        .nullable(),
      /** That round's attempts only. */
      attempts: z.array(RaveAttempt),
      hypotheses: z.array(RaveRoundLog).default([]),
      evidence_plan: RaveEvidencePlan,
      finished_at: Timestamp,
    })
    .superRefine((r, ctx) => {
      const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
      const want = VERDICT_CODE[r.verdict];
      if (want ? r.reason_code !== want : DECIDED_CODES.has(r.reason_code))
        issue('reason_code', want ? `${r.verdict} goes with ${want}` : `${r.reason_code} does not go with ${r.verdict}`);
      if (r.round && r.attempts.some((a) => a.strategy !== r.round?.strategy)) issue('attempts', 'attempts belong to the round');
      if (!r.round && r.attempts.length > 0) issue('round', 'attempts need their round');
      const reproduced = r.attempts.filter((a) => a.outcome === 'reproduced').length;
      const confirm = r.round?.confirm_min ?? Number.POSITIVE_INFINITY;
      const won = r.verdict === 'reproduced' || r.verdict === 'flaky';
      if (won !== (r.winning_strategy !== null)) issue('winning_strategy', 'set exactly when the verdict is reproduced or flaky');
      if (won && r.shortest_steps.length === 0) issue('shortest_steps', 'a reproduction has its steps');
      if (r.verdict === 'reproduced' && reproduced < confirm) issue('verdict', 'reproduced needs confirm_min reproduced attempts');
      if (r.verdict === 'flaky' && (reproduced === 0 || reproduced >= confirm))
        issue('verdict', 'flaky is at least one, fewer than confirm_min');
      if (
        r.verdict === 'not_reproduced' &&
        (!r.round || r.attempts.length < r.round.attempts_planned || r.attempts.some((a) => a.outcome !== 'not_reproduced'))
      )
        issue('verdict', 'not_reproduced needs every planned attempt to reach the trigger and see no symptom');
    }),
  'The verdict of verifying one lead, with the round that decided it.',
);
export type RaveReport = z.infer<typeof RaveReport>;
