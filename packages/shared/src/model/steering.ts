// Exploration and steering (spec §21): element references, element outcomes, broken edges, the arrival checklist
// and the assignments. Shared by the agent protocol and the brain-facing MCP tools.
import { z } from 'zod';
import { id, named, Timestamp } from '../common.js';
import { Target } from '../engine/results.js';
import { AssignmentId, InputId, JobId, ScreenId, StateId } from '../ids.js';
import { InputKind, Known } from './known.js';
import { ElementType, InteractivityConfidence } from './map.js';

/** An element as the agent names it: visible label, type and region (no content values). */
export const ElementRef = named('ElementRef', z.object({ label: z.string().min(1), type: ElementType, region: z.string().nullable() }));
export type ElementRef = z.infer<typeof ElementRef>;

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

// Assignments by element id (docs/reference/engine-contract.md): the one way a job gets a target.

/**
 * One step of the way to a target, over an edge of the checker's map: the kind of input, the label of the control as
 * the checker named it, and the screen it leads to. Every part is the checker's own; control makes up none.
 */
export const WayHop = named(
  'WayHop',
  z.object({
    kind: InputKind,
    label: z.string().min(1).max(300),
    from_state_id: StateId,
    to_state_id: StateId,
    to_screen_id: ScreenId,
    to_screen_name: z.string().min(1).max(300).optional(),
  }),
);
export type WayHop = z.infer<typeof WayHop>;

/**
 * Where the target of an assignment is, written by control each time it offers the assignment and never stored:
 * - `screen_name`, `state_name`: the names the map has for the screen and the state of the target.
 * - `way`: the steps from where the job stands to the screen of the target. A known empty list: the job stands on
 *   it. Unknown: the map has no way, or control cannot say where the job stands. Missing: this map is not routed
 *   with the offer (the built-in map answers `memory.route`).
 */
export const AssignmentWhere = named(
  'AssignmentWhere',
  z.object({
    screen_name: z.string().min(1).max(300).optional(),
    state_name: z.string().min(1).max(300).optional(),
    way: Known(z.array(WayHop)).optional(),
  }),
);
export type AssignmentWhere = z.infer<typeof AssignmentWhere>;

/** One target given to one job. The target names its element by id; the agent copies the id into its inputs. */
export const Assignment = named(
  'Assignment',
  z.object({ id: AssignmentId, job_id: JobId, target: Target, where: AssignmentWhere.optional() }),
);
export type Assignment = z.infer<typeof Assignment>;

/**
 * How many acts in a row an agent may make for something else while its assignment is open. The way to a target and
 * the form around it fit in well; an agent that goes past it is not on its way, and the target goes back
 * (`not_attempted`).
 */
export const ASSIGNMENT_PATIENCE = 6;

/**
 * Why an agent did not execute an assignment.
 * - `no_route`: it found no way to the screen of the target.
 * - `not_visible`: it reached the screen and the element was not there.
 * - `blocked_by_layer`: something lay over the element.
 * - `not_a_control`: the element is not something to act on.
 * - `needs_data`: acting on it needs data the agent does not have.
 * - `app_blank`: the app showed nothing.
 * - `not_attempted`: the agent kept acting on other things and never tried it. Written by the agent itself, never
 *   chosen by the brain.
 * - `other`: none of these; `said` tells.
 */
export const ASSIGNMENT_SKIP_REASONS = [
  'no_route',
  'not_visible',
  'blocked_by_layer',
  'not_a_control',
  'needs_data',
  'app_blank',
  'not_attempted',
  'other',
] as const;
export const AssignmentSkipReason = named('AssignmentSkipReason', z.enum(ASSIGNMENT_SKIP_REASONS));
export type AssignmentSkipReason = z.infer<typeof AssignmentSkipReason>;

/** The reasons a brain can give with skip_target: every code but the one the agent writes by itself. */
export const SaidSkipReason = AssignmentSkipReason.exclude(['not_attempted']);
export type SaidSkipReason = z.infer<typeof SaidSkipReason>;

/** What came of an assignment: the inputs that executed it, or a skip with a reason code a machine can group on. */
export const AssignmentResult = named(
  'AssignmentResult',
  z.object({
    assignment_id: AssignmentId,
    result: z.discriminatedUnion('type', [
      z.object({ type: z.literal('executed'), input_ids: z.array(InputId).min(1) }),
      z.object({
        type: z.literal('skipped'),
        reason_code: AssignmentSkipReason,
        /** The agent's words. For people. */
        said: z.string().min(1).max(4000).optional(),
      }),
    ]),
  }),
);
export type AssignmentResult = z.infer<typeof AssignmentResult>;
