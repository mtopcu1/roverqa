// C2: the action fact (docs/reference/engine-contract.md#action-fact). One act measured by the shared hands: the frame
// before, the action, when the app first reacted and when it settled, the frame after. Discovery and replay use the
// same record, measured the same way, so an engine can compare what an action did across runs.
//
// The agent sends it as the durable `action.fact` frame (protocol.ts), next to the existing `step` frame, and only to a
// control whose `welcome.accepted_frames` lists it (OPTIONAL_AGENT_FRAMES): an older control never sees it.
import { z } from 'zod';
import { CRED_REF_PATTERN, CredentialName, ImageRef, id, named, Point, Rect, Timestamp, Viewport } from '../common.js';
import type { ReplayAction } from '../model/findings.js';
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

/** The exact input of one action: typed text (credential references only), key, scroll, drop target, wait. */
const FactInputDetail = z.object({
  /** Exact text typed, credential references only. */
  text: z.string().nullable(),
  key: z.string().nullable(),
  scroll: z.object({ direction: z.enum(['up', 'down', 'left', 'right']), distance_px: z.number().int().nullable() }).nullable(),
  /** drag: content description of the drop target. */
  to_target: z.string().nullable().optional(),
  /** wait: how long. */
  wait_ms: z.number().int().nonnegative().nullable().optional(),
});

/** Every `{{cred:name}}` in typed text is listed in `credential_refs`. */
const refsListed = (a: { input: { text: string | null }; credential_refs: string[] }) =>
  [...(a.input.text ?? '').matchAll(CRED_REF_PATTERN)].every((m) => a.credential_refs.includes(m[1] as string));
const REFS_LISTED = { message: 'every {{cred:name}} in input.text must be listed in credential_refs', path: ['credential_refs'] };

/**
 * One input of an act, in the order the act did it (`FactAction.sequence`): what it was, the content description of
 * its target, and the exact input. "Select Done in the status dropdown" is a click on the dropdown, then a click on
 * the option.
 */
export const FactActionStep = named(
  'FactActionStep',
  z
    .object({
      kind: ActionKind,
      /** Content description of the target; null for keys, scrolls, waits and typing into the focused field. */
      target: z.string().nullable(),
      input: FactInputDetail,
      /** Names of the credentials `input.text` references. */
      credential_refs: z.array(CredentialName).default([]),
    })
    .refine(refsListed, REFS_LISTED),
);
export type FactActionStep = z.infer<typeof FactActionStep>;

/**
 * The action as it can be performed again: a content description of the target (never coordinates as the way to find
 * it) and the exact input. Typed text holds `{{cred:name}}` references only, never a credential value, and every
 * reference it holds is listed in `credential_refs`.
 *
 * `kind`, `target` and `input` describe the act's last input. An act of several inputs lists all of them, in order,
 * in `sequence`: a replay performs the whole sequence, not only the last input.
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
      input: FactInputDetail,
      /** Names of the credentials `input.text` references. */
      credential_refs: z.array(CredentialName).default([]),
      /**
       * Every input of the act, in order; the last is the one `kind`, `target` and `input` describe. Missing on facts
       * from older agents: then the act is known only by its last input.
       */
      sequence: z.array(FactActionStep).min(1).optional(),
    })
    .refine(refsListed, REFS_LISTED)
    .refine((a) => !a.sequence || a.sequence.at(-1)?.kind === a.kind, {
      message: "the sequence ends with the action's own input (same kind)",
      path: ['sequence'],
    }),
);
export type FactAction = z.infer<typeof FactAction>;

const REPLAY_TYPE: Partial<Record<ActionKind, string>> = {
  click: 'Tap',
  double_click: 'DoubleClick',
  right_click: 'RightClick',
  hover: 'Hover',
  type: 'Input',
  key: 'KeyboardPress',
  scroll: 'Scroll',
  drag: 'DragAndDrop',
  wait: 'Sleep',
};

/**
 * The act as recorded actions a replay performs in order (`ReproStep.actions`): every input of `sequence`, or the
 * last input alone for a fact without one. Located by content description only (`center` null). Null when an input
 * has no recorded form (a browser control, `other`): replay the step from its instruction instead.
 */
export function factReplayActions(a: FactAction): ReplayAction[] | null {
  const steps: Pick<FactActionStep, 'kind' | 'target' | 'input'>[] = a.sequence ?? [a];
  const out: ReplayAction[] = [];
  for (const s of steps) {
    const type = REPLAY_TYPE[s.kind];
    if (!type) return null;
    out.push({
      action_type: type,
      center: null,
      text: s.input.text,
      key: s.input.key,
      scroll: s.input.scroll,
      locate_prompt: s.target,
      ...(s.input.to_target ? { to_locate_prompt: s.input.to_target } : {}),
    });
  }
  return out;
}

/** Is this fact the act of its step (what a replay performs), not a retry? Facts from older agents are acts. */
export function isActFact(f: { role?: FactRole | undefined }): boolean {
  return f.role !== 'retry';
}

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

/**
 * What a fact is within its intent (one step: one instruction can take several tries). `act`: the inputs that got
 * there, what a replay performs. `retry`: a try that didn't get there, kept as evidence; a replay skips it.
 */
export const FACT_ROLES = ['act', 'retry'] as const;
export const FactRole = named('FactRole', z.enum(FACT_ROLES));
export type FactRole = z.infer<typeof FactRole>;

/**
 * Why a try was a retry: `no_reaction` = nothing visible changed (another input on the same target followed),
 * `undone` = a later input of the same act brought the screen back to where it was before this one (a menu opened
 * and closed again), `missed_target` = nothing changed and the next try hit another element. Open: a newer agent may
 * add reasons.
 */
export const RETRY_REASONS = ['no_reaction', 'undone', 'missed_target'] as const;
export const RetryReason = named('RetryReason', openEnum(RETRY_REASONS));
export type RetryReason = z.infer<typeof RetryReason>;

/**
 * Signals about the act, measured, not judged: `repeated_input` = the act's helper gave the same target a second
 * pointer input within one intent; `first_input_no_reaction` = and the first of them changed nothing visible (the
 * "needs two clicks" symptom). Open: a newer agent may add signals.
 */
export const FACT_SIGNALS = ['repeated_input', 'first_input_no_reaction'] as const;
export const FactSignal = named('FactSignal', openEnum(FACT_SIGNALS));
export type FactSignal = z.infer<typeof FactSignal>;

const at = (t: string | null | undefined) => (t == null ? null : Date.parse(t));

/** When the act happened, first changed the screen and came to rest. Shared by facts, leads and attempts. */
export const FactTimings = named(
  'FactTimings',
  z.object({
    /** The input moment: just before the input reached the page, never before the locate. */
    acted_at: Timestamp,
    /** First visible change, at `measure.check_ms` resolution; null = none. */
    first_reaction_at: Timestamp.nullable(),
    /**
     * Set when the screen was not watched from the input, only looked at later (the act's own helper was still busy):
     * the first look that showed the reaction. `first_reaction_at` is then an upper bound, not a measurement, and a
     * consumer must not read a slow response from it. Missing: `first_reaction_at` was watched from the input.
     */
    first_look_at: Timestamp.nullable().optional(),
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
      /**
       * The fact's role within its step (`FACT_ROLES`). Missing on facts from older agents: then the fact is the act.
       * A step's facts in `seq` order end with its act; its retries come before it.
       */
      role: FactRole.optional(),
      /** Why this try was a retry; only with `role: retry`. */
      retry_reason: RetryReason.nullable().optional(),
      /** Measured signals about the act (`FACT_SIGNALS`); missing or empty = none. */
      signals: z.array(FactSignal).optional(),
    })
    .superRefine((f, ctx) => {
      if (f.retry_reason != null && f.role !== 'retry')
        ctx.addIssue({ code: 'custom', path: ['retry_reason'], message: 'a retry reason goes only with role retry' });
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
      const look = at(f.timestamps.first_look_at);
      if (look !== null && look < acted)
        ctx.addIssue({ code: 'custom', path: ['timestamps', 'first_look_at'], message: 'first look before the act' });
      if (look !== null && first !== null && first > look)
        ctx.addIssue({
          code: 'custom',
          path: ['timestamps', 'first_reaction_at'],
          message: 'a reaction seen first on a look comes no later than that look',
        });
      if (f.settle !== 'no_reaction' && first === null)
        ctx.addIssue({ code: 'custom', path: ['settle'], message: `${f.settle} needs a first reaction` });
      if (f.act_status === 'ok' && (f.after === null || f.outcome === null))
        ctx.addIssue({ code: 'custom', path: ['after'], message: 'an act that happened has an after frame and an outcome' });
    }),
  'One act measured by the shared hands: before frame, action, reaction, settle, after frame.',
);
export type ActionFact = z.infer<typeof ActionFact>;
