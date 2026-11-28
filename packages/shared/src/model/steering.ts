// Exploration and steering (spec §21): element references, shortlist targets, element outcomes, broken edges,
// and the arrival checklist. Shared by the agent protocol and the brain-facing MCP tools.
import { z } from 'zod';
import { id, named, Timestamp } from '../common.js';
import { ElementType, InteractivityConfidence } from './map.js';

/** An element as the agent names it: visible label, type and region (no content values). */
export const ElementRef = named('ElementRef', z.object({ label: z.string().min(1), type: ElementType, region: z.string().nullable() }));
export type ElementRef = z.infer<typeof ElementRef>;

/** One scored open exit on the steering shortlist (spec §21.2). */
export const ShortlistTarget = named(
  'ShortlistTarget',
  z.object({
    target_id: z.string().min(1),
    screen_id: id('screen'),
    screen_name: z.string(),
    area: z.string(),
    kind: z.enum(['element', 'scroll', 'hover', 'screen']),
    element: ElementRef.nullable(),
    /** kind scroll: the unseen scroll band (0-based tenths of the extent). */
    region_band: z.number().int().min(0).max(9).nullable(),
    score: z.number(),
    /** One line for the brain: why this target. */
    reason: z.string(),
    /** Drawn score-weighted at random (the randomness share), not by top score. */
    random: z.boolean(),
  }),
);
export type ShortlistTarget = z.infer<typeof ShortlistTarget>;

/** Agent → control: what trying (or hovering) an element did (spec §21.3, §21.4). Idempotent upsert by id. */
export const ElementOutcome = named(
  'ElementOutcome',
  z.object({
    id: id('elementOutcome'),
    project_id: id('project'),
    job_id: id('job'),
    session_id: id('session'),
    step_id: id('step').nullable(),
    screen_id: id('screen').nullable(),
    /** Observation of the screen the element was tried on. Anchor for recompute (screen ids are derived). */
    observation_id: id('observation'),
    element: ElementRef,
    probe: z.enum(['act', 'hover']),
    /**
     * act: exit (another screen), local (changed in place), inert (nothing changed), dead_control_candidate (a
     * high-confidence element that did nothing; goes through the findings checks, never straight to a suspect).
     * hover: whether visible hover feedback appeared.
     */
    outcome: z.enum(['exit', 'local', 'inert', 'dead_control_candidate', 'hover_feedback', 'no_hover_feedback']),
    to_screen_id: id('screen').nullable(),
    to_observation_id: id('observation').nullable(),
    /** Confidence after the probe (hover feedback raises it). */
    confidence_after: InteractivityConfidence.nullable(),
    at: Timestamp,
  }),
);
export type ElementOutcome = z.infer<typeof ElementOutcome>;

/** Agent → control: a known route edge did not lead where memory said (spec §21.5). Idempotent upsert by id. */
export const RouteEdgeBroken = named(
  'RouteEdgeBroken',
  z.object({
    id: id('elementOutcome'),
    project_id: id('project'),
    job_id: id('job'),
    session_id: id('session'),
    step_id: id('step'),
    transition_id: id('transition'),
    expected_screen_id: id('screen'),
    actual_screen_id: id('screen').nullable(),
    /** Where the replay actually landed. */
    observation_id: id('observation').nullable(),
    at: Timestamp,
  }),
);
export type RouteEdgeBroken = z.infer<typeof RouteEdgeBroken>;

/** Input classes the arrival checklist asks to try on each text field (spec §21.6). */
export const INPUT_CLASSES = ['empty', 'long', 'special', 'invalid'] as const;
export const InputClass = named('InputClass', z.enum(INPUT_CLASSES));
export type InputClass = z.infer<typeof InputClass>;

/** What is left to try on the current screen (spec §21.6). Built by the agent; text only. */
export const ArrivalChecklist = named(
  'ArrivalChecklist',
  z.object({
    screen_id: id('screen').nullable(),
    screen_name: z.string().nullable(),
    untried_elements: z.array(z.object({ label: z.string(), type: ElementType, confidence: InteractivityConfidence })),
    /** Per text field: input classes not tried yet. */
    untried_inputs: z.array(z.object({ field: z.string(), classes: z.array(InputClass).min(1) })),
    escape_back_tried: z.boolean(),
    double_click_tried: z.boolean(),
    /** Unseen parts of a long screen. */
    unscrolled: z.boolean(),
    /** Checklist exhausted: nothing left here. */
    done: z.boolean(),
    /** Short steering hints for this screen (one line each), e.g. kinds of actions not tried here yet. */
    hints: z.array(z.string()).optional(),
  }),
);
export type ArrivalChecklist = z.infer<typeof ArrivalChecklist>;

// RPC shapes for steering (spec §21.2, §21.7). Exported here; control registers them in RPC_METHODS together with
// their handlers (`claim.renew`, `steer.shortlist`, `steer.pick`).

/** `claim.renew`: renew the lease on a picked target while working on it. */
export const ClaimRenewParams = z.object({ claim_id: id('claim') });
export const ClaimRenewResult = z.object({ renewed: z.boolean(), expires_at: Timestamp.nullable() });

/** `steer.shortlist`: ~5 scored open exits for this agent. Respects claims, the diversity brake and the random share. */
export const SteerShortlistParams = z.object({
  job_id: id('job'),
  screen_id: id('screen').nullable(),
  limit: z.number().int().min(1).max(10).default(5),
});
export const SteerShortlistResult = named(
  'SteerShortlistResult',
  z.object({
    shortlist_id: id('shortlist'),
    targets: z.array(ShortlistTarget),
    /** Set when an area exceeded the brake share: the shortlist only holds other areas. */
    brake: z.object({ area: z.string(), share: z.number().min(0).max(1) }).nullable(),
    random_share: z.number().min(0).max(1),
    free_exploration: z.object({ offered: z.boolean(), reason: z.string() }),
  }),
);
export type SteerShortlistResult = z.infer<typeof SteerShortlistResult>;

/** `steer.pick`: the brain's choice: a shortlist target, an override with its own target, or free exploration. */
export const SteerPickParams = z.object({
  job_id: id('job'),
  shortlist_id: id('shortlist').nullable(),
  target_id: z.string().nullable(),
  override: z
    .object({ screen_id: id('screen').nullable(), element_label: z.string().nullable(), description: z.string().min(1) })
    .nullable(),
  free: z.boolean().default(false),
  why: z.string().min(1),
});
export const SteerPickResult = named(
  'SteerPickResult',
  z.object({
    pick_id: id('pick'),
    kind: z.enum(['shortlist', 'random', 'override', 'free']),
    claim_id: id('claim').nullable(),
    granted: z.boolean(),
    held_by_other: z.boolean(),
    expires_at: Timestamp.nullable(),
    /** The target is on another screen than the agent's current one. */
    route_needed: z.boolean(),
  }),
);
export type SteerPickResult = z.infer<typeof SteerPickResult>;
