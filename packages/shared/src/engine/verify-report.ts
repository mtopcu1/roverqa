// C6: the verification report (docs/reference/engine-contract.md#verification-report). The verdict of verifying one
// lead, with the round of attempts that decided it, the shortest steps that reproduce, the full recorded path with
// the steps that matter marked, the environment it ran in, the log of strategies tried and what the issue should show.
// Kept as stored shapes: the verification history of findings from before the rebuild is shown read-only in them.
//
// The schema holds the rule that a broken path or a lost job is never "not reproduced": `not_reproduced` needs every
// planned attempt of the round, each of which reached the trigger and saw no symptom. Anything less is `inconclusive`.
import { z } from 'zod';
import { ImageRef, id, named, Timestamp, Viewport } from '../common.js';
import { ReproStep } from '../model/findings.js';
import { InfraError } from '../model/infra.js';
import { ElementIdentity, FactTimings } from './act-parts.js';
import { EngineId, isKnown, openEnum } from './open.js';
import { FreshStartMethod, VERIFY_CONDITION_KINDS, VerifyStrategyKind } from './verify-plan.js';

export const VERIFY_VERDICTS = ['reproduced', 'flaky', 'not_reproduced', 'inconclusive'] as const;
export const VerifyVerdict = named('VerifyVerdict', z.enum(VERIFY_VERDICTS));
export type VerifyVerdict = z.infer<typeof VerifyVerdict>;

/**
 * Why, as a code. `confirmed` goes with reproduced, `partial` with flaky, `symptom_absent` with not_reproduced; the
 * rest are the reasons a replay could not decide: the path broke, the app was on another screen (or in another state)
 * before the trigger, the job was lost, the host was too busy to measure, the deadline passed, the app didn't come up,
 * the measurement and the vision check disagreed, a model service refused (`infra_error`: budget, auth, rate limit,
 * outage; the attempt's `infra_error` says which), or an error.
 *
 * Open: a code this build doesn't know reads as `error`, and the code as sent is kept in `reason_code_raw`.
 */
export const VERIFY_REASON_CODES = [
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
  'infra_error',
  'error',
] as const;
export const VerifyReasonCode = named('VerifyReasonCode', openEnum(VERIFY_REASON_CODES));
export type VerifyReasonCode = (typeof VERIFY_REASON_CODES)[number];

const VERDICT_CODE: Partial<Record<VerifyVerdict, VerifyReasonCode>> = {
  reproduced: 'confirmed',
  flaky: 'partial',
  not_reproduced: 'symptom_absent',
};
const DECIDED_CODES = new Set<string>(Object.values(VERDICT_CODE));

/** An unknown reason code becomes `error`; the code as sent goes to `reason_code_raw`. */
function knownReason<T extends { reason_code: string | null; reason_code_raw?: string | null | undefined }>(v: T): T {
  if (v.reason_code === null || isKnown(VERIFY_REASON_CODES, v.reason_code)) return v;
  return { ...v, reason_code: 'error', reason_code_raw: v.reason_code };
}

/** One condition of the plan, checked on one attempt. `met` null = could not tell (counts as not met). */
export const VerifyConditionResult = named(
  'VerifyConditionResult',
  z.object({
    /** The condition's kind; a kind the agent doesn't know is reported with `met` null. */
    kind: openEnum(VERIFY_CONDITION_KINDS),
    met: z.boolean().nullable(),
    detail: z.string().nullable(),
    /** The value checked: a response time in ms, an element's text, the vision answer. */
    measured: z.union([z.number(), z.string(), z.boolean()]).nullable(),
  }),
);
export type VerifyConditionResult = z.infer<typeof VerifyConditionResult>;

export const VerifyAttempt = named(
  'VerifyAttempt',
  z
    .object({
      plan_id: EngineId,
      finding_id: id('finding'),
      job_id: id('job'),
      /** Index into the plan's strategies, and its kind. */
      strategy: z.number().int().nonnegative(),
      strategy_kind: VerifyStrategyKind,
      /** 0-based within the round. */
      index: z.number().int().nonnegative(),
      started_at: Timestamp,
      ended_at: Timestamp,
      /** The app was in the plan's before-state (else on the trigger's `from_screen`) and the trigger was performed. */
      reached_trigger: z.boolean(),
      /**
       * Steps of setup, path and trigger done before the attempt ended (all of them when it reached the trigger).
       * Missing = not reported.
       */
      steps_reached: z.number().int().nonnegative().nullable().optional(),
      outcome: z.enum(['reproduced', 'not_reproduced', 'inconclusive']),
      /**
       * A not_reproduced attempt whose effect was close to the lead's (reached the trigger, slightly off): the engine
       * may probe the same strategy once more before moving on. Missing = false.
       */
      near_miss: z.boolean().optional(),
      /** Inconclusive attempts: why, as a code and in words. */
      reason_code: VerifyReasonCode.nullable(),
      /** Set when `reason_code` arrived as a code this build doesn't know (it then reads `error`). */
      reason_code_raw: z.string().nullable().optional(),
      reason: z.string().nullable(),
      observed: z.object({
        conditions: z.array(VerifyConditionResult),
        /** The trigger's action fact. */
        fact_id: id('actionFact').nullable().optional(),
        /** The trigger's target as the hands found it: its identity and match score. */
        element: ElementIdentity.nullable().optional(),
        /** The trigger's timings. */
        timings: FactTimings.nullable().optional(),
      }),
      /** Frames before and after the trigger, and any others the conditions looked at. */
      evidence: z.object({ before: ImageRef.nullable(), after: ImageRef.nullable(), frames: z.array(ImageRef).default([]) }),
      /** 1-minute load average per CPU while measuring. */
      host_load: z.number().nonnegative().nullable(),
      /** Reason `infra_error`: the refusal (the attempt is inconclusive). Missing otherwise. */
      infra_error: InfraError.nullable().optional(),
    })
    .superRefine((a, ctx) => {
      if (a.infra_error && a.outcome !== 'inconclusive')
        ctx.addIssue({ code: 'custom', path: ['infra_error'], message: 'an attempt a model service refused is inconclusive' });
      if (a.outcome !== 'inconclusive' && !a.reached_trigger)
        ctx.addIssue({ code: 'custom', path: ['outcome'], message: 'an attempt that never reached the trigger is inconclusive' });
      if (a.outcome === 'inconclusive' && (a.reason_code === null || DECIDED_CODES.has(a.reason_code)))
        ctx.addIssue({ code: 'custom', path: ['reason_code'], message: 'an inconclusive attempt says why it could not decide' });
      if (a.near_miss && a.outcome !== 'not_reproduced')
        ctx.addIssue({ code: 'custom', path: ['near_miss'], message: 'a near miss reached the trigger and did not reproduce' });
      const met = a.observed.conditions.map((c) => c.met);
      if (a.outcome === 'reproduced' && (met.length === 0 || met.some((m) => m !== true)))
        ctx.addIssue({ code: 'custom', path: ['observed', 'conditions'], message: 'a reproduced attempt met every condition' });
      if (a.outcome === 'not_reproduced' && !met.includes(false))
        ctx.addIssue({
          code: 'custom',
          path: ['observed', 'conditions'],
          message: 'a not_reproduced attempt has a condition seen not met',
        });
    })
    .transform(knownReason),
  'One replay attempt of a verification plan, on a fresh app.',
);
export type VerifyAttempt = z.infer<typeof VerifyAttempt>;

/** What the issue shows: which path, and the frames in display order. */
export const VerifyEvidencePlan = named(
  'VerifyEvidencePlan',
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
export type VerifyEvidencePlan = z.infer<typeof VerifyEvidencePlan>;

/** One strategy round that ran, in order: the hypothesis log. */
export const VerifyRoundLog = named(
  'VerifyRoundLog',
  z.object({
    strategy: z.number().int().nonnegative(),
    kind: VerifyStrategyKind,
    hypothesis_id: EngineId.nullable(),
    summary: z.string().nullable(),
    attempts: z.number().int().nonnegative(),
    reproduced: z.number().int().nonnegative(),
    verdict: VerifyVerdict,
    note: z.string().nullable(),
  }),
);
export type VerifyRoundLog = z.infer<typeof VerifyRoundLog>;

/** Where the verification ran: the app version, the viewport, how each attempt started fresh, the host load. */
export const VerifyEnvironment = named(
  'VerifyEnvironment',
  z.object({
    app_version: z.string().nullable(),
    viewport: Viewport.nullable(),
    fresh_start: FreshStartMethod.nullable(),
    /** Highest 1-minute load average per CPU over the round's attempts. */
    host_load: z.number().nonnegative().nullable(),
  }),
);
export type VerifyEnvironment = z.infer<typeof VerifyEnvironment>;

/** One step of the full recorded path, marked when it is one of the shortest steps that reproduce. */
export const FullPathStep = named('FullPathStep', z.object({ step: ReproStep, in_shortest: z.boolean() }));
export type FullPathStep = z.infer<typeof FullPathStep>;

export const VerifyReport = named(
  'VerifyReport',
  z
    .object({
      plan_id: EngineId,
      finding_id: id('finding'),
      verdict: VerifyVerdict,
      reason_code: VerifyReasonCode,
      /** Set when `reason_code` arrived as a code this build doesn't know (it then reads `error`). */
      reason_code_raw: z.string().nullable().optional(),
      /** One line for people. */
      reason: z.string().min(1),
      /** The strategy whose round reproduced (reproduced, flaky); null otherwise. */
      winning_strategy: z.object({ index: z.number().int().nonnegative(), kind: VerifyStrategyKind }).nullable(),
      /** The shortest steps that reproduce, from the fresh app: setup, path, trigger. [] when nothing reproduced. */
      shortest_steps: z.array(ReproStep),
      /** Everything recorded from the fresh app to the trigger, for reference. Missing = not kept. */
      full_path: z.array(FullPathStep).optional(),
      /** The round that decided the verdict; null when none ran (a job lost before its first attempt). */
      round: z
        .object({
          strategy: z.number().int().nonnegative(),
          kind: VerifyStrategyKind,
          attempts_planned: z.number().int().positive(),
          confirm_min: z.number().int().positive(),
        })
        .nullable(),
      /** That round's attempts only. */
      attempts: z.array(VerifyAttempt),
      hypotheses: z.array(VerifyRoundLog).default([]),
      environment: VerifyEnvironment.nullable().optional(),
      evidence_plan: VerifyEvidencePlan,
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
        // nosemgrep: node_logic_bypass -- validates a report against its own plan; no access decision
        (!r.round || r.attempts.length < r.round.attempts_planned || r.attempts.some((a) => a.outcome !== 'not_reproduced'))
      )
        issue('verdict', 'not_reproduced needs every planned attempt to reach the trigger and see no symptom');
    })
    .transform(knownReason),
  'The verdict of verifying one lead, with the round that decided it.',
);
export type VerifyReport = z.infer<typeof VerifyReport>;
