// Exploration and steering (spec §21): element references, steering targets, element outcomes, broken edges,
// and the arrival checklist. Shared by the agent protocol and the brain-facing MCP tools.
import { z } from 'zod';
import { id, named, Timestamp } from '../common.js';
import { Target } from '../engine/results.js';
import { AssignmentId, InputId, JobId } from '../ids.js';
import { ElementType, InteractivityConfidence } from './map.js';

/** An element as the agent names it: visible label, type and region (no content values). */
export const ElementRef = named('ElementRef', z.object({ label: z.string().min(1), type: ElementType, region: z.string().nullable() }));
export type ElementRef = z.infer<typeof ElementRef>;

/** The name of the field that says what to do after a target. A constant, so no object literal spells a thenable. */
const THEN = 'then';

/** One scored open exit of the steering map: what an assignment points at (spec §21.2). */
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
    /**
     * An action pair's follow-up owed after the element (an untried pair): press it again, undo, reload, cancel what it
     * opened, go back. Doing the follow-up right after the element, or right after one's own act on it, executes it.
     */
    [THEN]: z.enum(['again', 'undo', 'reload', 'cancel', 'back']).nullable().default(null),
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
// their handlers (`claim.renew`, `steer.assign`, `steer.skip`).

/** `claim.renew`: renew the lease on the assigned target while working on it. */
export const ClaimRenewParams = z.object({ claim_id: id('claim') });
export const ClaimRenewResult = z.object({ renewed: z.boolean(), expires_at: Timestamp.nullable() });

/**
 * `steer.assign`: the job's next target. Control assigns one target per step: the job's open assignment while it is
 * neither executed nor skipped, else a new one (claims, home area and the discovery randomness applied). `executed`
 * closes the given assignment as done first.
 */
export const SteerAssignParams = z.object({
  job_id: id('job'),
  screen_id: id('screen').nullable(),
  executed: id('pick').nullable().default(null),
});
/** `steer.skip`: the agent does not execute the assignment, for a concrete reason; logged, and the next one assigned. */
export const SteerSkipParams = z.object({
  job_id: id('job'),
  pick_id: id('pick'),
  screen_id: id('screen').nullable(),
  reason: z.string().min(1),
});
/** An assignment: `assigned` (the ranked choice), `random` (the randomness share's draw) or `free` (nothing to assign). */
export const SteerAssignment = named(
  'SteerAssignment',
  z.object({
    pick_id: id('pick'),
    kind: z.enum(['assigned', 'random', 'free']),
    /** Null for `free`. */
    target: ShortlistTarget.nullable(),
    /** Why there is no target (`free`), else null. */
    free_reason: z.string().nullable(),
    claim_id: id('claim').nullable(),
    expires_at: Timestamp.nullable(),
    /** The target is on another screen than the agent's current one. */
    route_needed: z.boolean(),
  }),
);
export type SteerAssignment = z.infer<typeof SteerAssignment>;

// Assignments by element id (docs/reference/engine-contract.md). They stand beside the shapes above until the agents
// of the old protocol are gone.

/** One target given to one job. The target names its element by id; the agent copies the id into its inputs. */
export const Assignment = named('Assignment', z.object({ id: AssignmentId, job_id: JobId, target: Target }));
export type Assignment = z.infer<typeof Assignment>;

/**
 * Why an agent did not execute an assignment.
 * - `no_route`: it found no way to the screen of the target.
 * - `not_visible`: it reached the screen and the element was not there.
 * - `blocked_by_layer`: something lay over the element.
 * - `not_a_control`: the element is not something to act on.
 * - `needs_data`: acting on it needs data the agent does not have.
 * - `app_blank`: the app showed nothing.
 * - `other`: none of these; `said` tells.
 */
export const ASSIGNMENT_SKIP_REASONS = [
  'no_route',
  'not_visible',
  'blocked_by_layer',
  'not_a_control',
  'needs_data',
  'app_blank',
  'other',
] as const;

/** What came of an assignment: the inputs that executed it, or a skip with a reason code a machine can group on. */
export const AssignmentResult = named(
  'AssignmentResult',
  z.object({
    assignment_id: AssignmentId,
    result: z.discriminatedUnion('type', [
      z.object({ type: z.literal('executed'), input_ids: z.array(InputId).min(1) }),
      z.object({
        type: z.literal('skipped'),
        reason_code: z.enum(ASSIGNMENT_SKIP_REASONS),
        /** The agent's words. For people. */
        said: z.string().min(1).max(4000).optional(),
      }),
    ]),
  }),
);
export type AssignmentResult = z.infer<typeof AssignmentResult>;
