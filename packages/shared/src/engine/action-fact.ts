// C2: the action fact (docs/reference/engine-contract.md#action-fact). One act measured by the shared hands: the frame
// before, the action, when the app first reacted and when it settled, the frame after. Discovery and replay use the
// same record, measured the same way, so an engine can compare what an action did across runs.
//
// The agent sends it as the durable `action.fact` frame (protocol.ts), next to the existing `step` frame, and only to a
// control whose `welcome.accepted_frames` lists it (OPTIONAL_AGENT_FRAMES): an older control never sees it.
import { z } from 'zod';
import { CRED_REF_PATTERN, CredentialName, ImageRef, id, named, Point, Rect, Timestamp, Viewport } from '../common.js';
import { EngineId, openEnum } from './open.js';

/** What kind of input the action was. `browser_*` are browser controls, not a click on the page. */
export const ACTION_KINDS = [
  'click',
  'double_click',
  'right_click',
  'hover',
  'type',
  'key',
  'scroll',
  'drag',
  'browser_back',
  'browser_reload',
  'browser_resize',
  'wait',
  'other',
] as const;
export const ActionKind = named('ActionKind', z.enum(ACTION_KINDS));
export type ActionKind = z.infer<typeof ActionKind>;

/**
 * How closely an element matched one the engine knows, strongest first: the same element in the same start state,
 * the same element in another state, the same kind of element elsewhere, or only similar by meaning. Open: a newer
 * engine may add levels.
 */
export const MATCH_LEVELS = ['same_element_same_state', 'same_element_other_state', 'same_kind_elsewhere', 'similar_meaning'] as const;
export const MatchLevel = named('MatchLevel', openEnum(MATCH_LEVELS));
export type MatchLevel = z.infer<typeof MatchLevel>;

/**
 * An element as the engine identifies it: its opaque id, how sure the match is (0 to 1) and, where the engine
 * compared it with history, at which level. The content description (`target`) stays the way to find it again; this
 * is what lets a replay re-find it by identity first.
 */
export const ElementIdentity = named(
  'ElementIdentity',
  z.object({
    element_id: EngineId,
    match_score: z.number().min(0).max(1).nullable(),
    match_level: MatchLevel.nullable().optional(),
  }),
);
export type ElementIdentity = z.infer<typeof ElementIdentity>;

/**
 * The action as it can be performed again: a content description of the target (never coordinates as the way to find
 * it) and the exact input. Typed text holds `{{cred:name}}` references only, never a credential value, and every
 * reference it holds is listed in `credential_refs`.
 */
export const FactAction = named(
  'FactAction',
  z
    .object({
      kind: ActionKind,
      /** The instruction it came from (the brain's, or the plan step's), with credential references only. */
      instruction: z.string().nullable(),
      /** Content description of the target ("the Save button in the task form"); null for keys, scrolls, waits. */
      target: z.string().nullable(),
      /** The target's identity, when an engine identified it. Missing on facts from agents that know no engine. */
      element: ElementIdentity.nullable().optional(),
      input: z.object({
        /** Exact text typed, credential references only. */
        text: z.string().nullable(),
        key: z.string().nullable(),
        scroll: z.object({ direction: z.enum(['up', 'down', 'left', 'right']), distance_px: z.number().int().nullable() }).nullable(),
        /** drag: content description of the drop target. */
        to_target: z.string().nullable().optional(),
        /** wait: how long. */
        wait_ms: z.number().int().nonnegative().nullable().optional(),
      }),
      /** Names of the credentials `input.text` references. */
      credential_refs: z.array(CredentialName).default([]),
    })
    .refine((a) => [...(a.input.text ?? '').matchAll(CRED_REF_PATTERN)].every((m) => a.credential_refs.includes(m[1] as string)), {
      message: 'every {{cred:name}} in input.text must be listed in credential_refs',
      path: ['credential_refs'],
    }),
);
export type FactAction = z.infer<typeof FactAction>;

/** Where the target was found on the before frame. Data only: a replay locates by `prompt` again. */
export const LocatedTarget = named(
  'LocatedTarget',
  z.object({
    prompt: z.string(),
    center: Point,
    rect: Rect.nullable(),
    /** A second, finer locate pass moved the point (small targets). */
    refined: z.boolean(),
  }),
);
export type LocatedTarget = z.infer<typeof LocatedTarget>;

/**
 * How the screen came to rest after the act:
 * - `settled`: it changed and then stopped changing within the grace period;
 * - `not_settled`: it changed and was still changing when the grace period ended;
 * - `no_reaction`: nothing changed within the grace period.
 */
export const SETTLE_RESULTS = ['settled', 'not_settled', 'no_reaction'] as const;
export const SettleResult = named('SettleResult', z.enum(SETTLE_RESULTS));
export type SettleResult = z.infer<typeof SettleResult>;

/**
 * What the act did, measured on the frames (no judgement of whether that was right): `exit` = another screen, `local`
 * = changed in place, `inert` = nothing changed, `hover_feedback` / `no_hover_feedback` for hovers.
 */
export const OUTCOME_CLASSES = ['exit', 'local', 'inert', 'hover_feedback', 'no_hover_feedback'] as const;
export const OutcomeClass = named('OutcomeClass', z.enum(OUTCOME_CLASSES));
export type OutcomeClass = z.infer<typeof OutcomeClass>;

/** Whether the input happened: `not_located` = the target wasn't found, `failed` = the input errored or timed out. */
export const ActStatus = named('ActStatus', z.enum(['ok', 'not_located', 'failed']));
export type ActStatus = z.infer<typeof ActStatus>;

const at = (t: string | null | undefined) => (t == null ? null : Date.parse(t));

/** When the act happened, first changed the screen and came to rest. Shared by facts, leads and attempts. */
export const FactTimings = named(
  'FactTimings',
  z.object({
    /** The input moment: just before the input reached the page, never before the locate. */
    acted_at: Timestamp,
    /** First visible change, at `measure.check_ms` resolution; null = none. */
    first_reaction_at: Timestamp.nullable(),
    /** When the after frame was taken: settled, or the grace period ended. null with no after frame. */
    settled_at: Timestamp.nullable(),
    /** A long operation (visible progress) from its start to its end, when there was one. */
    long_operation_ms: z.number().int().nonnegative().nullable().optional(),
  }),
);
export type FactTimings = z.infer<typeof FactTimings>;

export const ActionFact = named(
  'ActionFact',
  z
    .object({
      /** Agent-generated; re-delivery is an idempotent upsert. */
      id: id('actionFact'),
      project_id: id('project'),
      job_id: id('job'),
      /** The exploring session. null only for a replay, which has no session: its facts are keyed by job and attempt. */
      session_id: id('session').nullable(),
      /** Replays without a session: the 0-based attempt within the job. Missing on discovery facts. */
      attempt: z.number().int().nonnegative().nullable().optional(),
      /** 1-based, gapless per session (per job attempt for a replay), in the order the acts happened. */
      seq: z.number().int().positive(),
      /** The step this act belongs to, when the act was part of one. */
      step_id: id('step').nullable(),
      /** `discovery`: an exploring session. `replay`: a verification replay (`plan_id` says which plan, when any). */
      source: z.enum(['discovery', 'replay']),
      plan_id: EngineId.nullable().optional(),
      action: FactAction,
      located: LocatedTarget.nullable(),
      act_status: ActStatus,
      /** The masked viewport frame right before the input. */
      before: ImageRef,
      /**
       * A second, earlier frame of the same screen, taken `delay_ms` before `before` with nothing done in between: the
       * regions that differ between the two move on their own (a clock, a spinner, a rotating banner), not because of
       * the act. Only on the first act on a newly reached screen. Missing = none taken (an older agent, or turned off).
       */
      baseline: z.object({ image: ImageRef, delay_ms: z.number().int().positive() }).nullable().optional(),
      /** The masked frame the settle ended on; null when the act didn't happen. */
      after: ImageRef.nullable(),
      timestamps: FactTimings,
      settle: SettleResult,
      /** null when the act didn't happen (`act_status` not ok). */
      outcome: OutcomeClass.nullable(),
      /** The settings this was measured with; a replay compares only facts measured alike. */
      measure: z.object({
        settle_ms: z.number().int().nonnegative(),
        grace_ms: z.number().int().nonnegative(),
        check_ms: z.number().int().positive(),
      }),
      environment: z.object({
        viewport: Viewport,
        /** The app's version or build as the target reports it; null = unknown. */
        app_version: z.string().nullable(),
        /** 1-minute load average per CPU while measuring. */
        host_load: z.number().nonnegative().nullable().optional(),
      }),
      /** Observations of the before and after frames, when the map identified them (anchors that survive rebuilds). */
      before_observation_id: id('observation').nullable().optional(),
      after_observation_id: id('observation').nullable().optional(),
    })
    .superRefine((f, ctx) => {
      if (f.session_id === null && (f.source !== 'replay' || f.attempt == null))
        ctx.addIssue({ code: 'custom', path: ['session_id'], message: 'only a replay fact goes without a session, keyed by its attempt' });
      const acted = at(f.timestamps.acted_at) as number;
      const first = at(f.timestamps.first_reaction_at);
      const settled = at(f.timestamps.settled_at);
      if (first !== null && first < acted)
        ctx.addIssue({ code: 'custom', path: ['timestamps', 'first_reaction_at'], message: 'first reaction before the act' });
      if (settled !== null && settled < (first ?? acted))
        ctx.addIssue({ code: 'custom', path: ['timestamps', 'settled_at'], message: 'settled before the act or its first reaction' });
      if (f.settle === 'no_reaction' && first !== null)
        ctx.addIssue({ code: 'custom', path: ['timestamps', 'first_reaction_at'], message: 'no_reaction has no first reaction' });
      if (f.settle !== 'no_reaction' && first === null)
        ctx.addIssue({ code: 'custom', path: ['settle'], message: `${f.settle} needs a first reaction` });
      if (f.act_status === 'ok' && (f.after === null || f.outcome === null))
        ctx.addIssue({ code: 'custom', path: ['after'], message: 'an act that happened has an after frame and an outcome' });
    }),
  'One act measured by the shared hands: before frame, action, reaction, settle, after frame.',
);
export type ActionFact = z.infer<typeof ActionFact>;
