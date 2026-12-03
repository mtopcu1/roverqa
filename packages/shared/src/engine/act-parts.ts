// The parts of an act that the stored records still name: the old lead, the verification plan and report kept for
// findings from before the rebuild, and the engine's views. The action fact that first carried them is gone: an act
// now crosses as its inputs (records.ts). Nothing here is sent by an agent.
import { z } from 'zod';
import { CRED_REF_PATTERN, CredentialName, named, Timestamp } from '../common.js';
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
 * The action as it can be performed again: a content description of the target (never coordinates as the way to find
 * it) and the exact input. Typed text holds `{{cred:name}}` references only, never a credential value, and every
 * reference it holds is listed in `credential_refs`.
 *
 * `kind`, `target` and `input` describe the act's last input.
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
      /** The target's identity, when an engine identified it. */
      element: ElementIdentity.nullable().optional(),
      input: FactInputDetail,
      /** Names of the credentials `input.text` references. */
      credential_refs: z.array(CredentialName).default([]),
    })
    .refine(refsListed, REFS_LISTED),
);
export type FactAction = z.infer<typeof FactAction>;

/**
 * How the screen came to rest after the act:
 * - `settled`: it changed and then stopped changing within the grace period;
 * - `not_settled`: it changed and was still changing when the grace period ended;
 * - `no_reaction`: nothing changed within the grace period.
 */
const SETTLE_RESULTS = ['settled', 'not_settled', 'no_reaction'] as const;
export const SettleResult = named('SettleResult', z.enum(SETTLE_RESULTS));
export type SettleResult = z.infer<typeof SettleResult>;

/**
 * What the act did, measured on the frames (no judgement of whether that was right): `exit` = another screen, `local`
 * = changed in place, `inert` = nothing changed, `hover_feedback` / `no_hover_feedback` for hovers.
 */
export const OutcomeClass = named('OutcomeClass', z.enum(['exit', 'local', 'inert', 'hover_feedback', 'no_hover_feedback']));
export type OutcomeClass = z.infer<typeof OutcomeClass>;

/** When the act happened, first changed the screen and came to rest. */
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
