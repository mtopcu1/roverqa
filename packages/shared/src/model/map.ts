// The map. Raw: screen observations and user corrections. Derived (recomputable): screens, members, transitions,
// flows, uncertain pairs. A full recompute = replay observations in order through the matcher, then apply corrections.
import { z } from 'zod';
import { ImageRef, id, named, Timestamp } from '../common.js';
import { Claim } from './usage.js';

/** Closed vocabulary for screen_kind; a closed list made descriptions stable (spike S0 §4). */
export const SCREEN_KINDS = [
  'list',
  'detail',
  'form',
  'settings',
  'wizard-step',
  'dashboard',
  'chat',
  'dialog',
  'empty-state',
  'error',
  'loading',
  'auth',
  'other',
] as const;
export const ScreenKind = named('ScreenKind', z.enum(SCREEN_KINDS));
export type ScreenKind = z.infer<typeof ScreenKind>;

/** Closed vocabulary for element types in a screen description (spec §21.2 candidates). */
export const ELEMENT_TYPES = [
  'button',
  'link',
  'tab',
  'input',
  'select',
  'checkbox',
  'toggle',
  'menu_item',
  'icon',
  'row',
  'card',
  'text',
  'other',
] as const;
export const ElementType = named('ElementType', z.enum(ELEMENT_TYPES));
export type ElementType = z.infer<typeof ElementType>;

/** How sure the vision model is that an element reacts to a click (spec §21.2). */
export const InteractivityConfidence = named('InteractivityConfidence', z.enum(['high', 'medium', 'low']));
export type InteractivityConfidence = z.infer<typeof InteractivityConfidence>;

/**
 * One visible element: a frontier candidate (spec §21.2). The label is the visible UI label (a button or field
 * name), never a content value such as a record title.
 */
export const ScreenElement = named(
  'ScreenElement',
  z.object({
    label: z.string(),
    type: ElementType,
    /** Generic layout region it sits in, from the description's `regions`. */
    region: z.string().nullable(),
    confidence: InteractivityConfidence,
    /** Partly covered by another element (a floating button, a sticky bar) or cut off by the viewport. */
    occluded: z.boolean().default(false),
  }),
);
export type ScreenElement = z.infer<typeof ScreenElement>;

/**
 * Structured screen description from the vision model at temperature 0 (spike S0 `json` prompt, plus §20 scroll
 * fields). Structure only, never content: names, numbers, dates and message bodies are ignored.
 */
export const ScreenDescription = named(
  'ScreenDescription',
  z.object({
    /** Section of the app in focus (highlighted nav item or page title), 1-3 words. Identity field. */
    app_area: z.string(),
    screen_kind: ScreenKind,
    /** Main heading, verbatim. Can pick up content (a month, a record name), so it is normalised before embedding. */
    title: z.string().nullable(),
    nav_selected: z.string().nullable(),
    /** Name of an open dialog, menu, popover or drawer. Identity field. */
    overlay: z.string().nullable(),
    /** Up to 6 generic layout regions, top-left to bottom-right. */
    regions: z.array(z.string()).max(6),
    /** Up to 8 visible button or tab labels, verbatim. Not embedded (they vary with data and scroll). */
    primary_controls: z.array(z.string()).max(8),
    /** Visible defects only: error text, broken layout, cut-off text, raw placeholders, blank areas. */
    anomalies: z.array(z.string()),
    /** The viewport can scroll further in this direction (content outside the viewport, spec §20). */
    scrollable: z.object({ vertical: z.boolean(), horizontal: z.boolean() }),
    more_content: z.object({ below: z.boolean(), right: z.boolean() }),
    /** Describe v2: visible elements with type and interactivity confidence (frontier candidates). */
    elements: z.array(ScreenElement).max(40).default([]),
    /** Describe v2: visible numbers, counters, badges and footers verbatim, e.g. "Showing 1-16 of 41". */
    counters: z.array(z.string()).max(12).default([]),
    /** Describe v2: overlapping or occluded elements, e.g. "floating help button covers the Next link". */
    occlusions: z.array(z.string()).max(8).default([]),
  }),
);
export type ScreenDescription = z.infer<typeof ScreenDescription>;

/** Identity fields used as the exact-match pre-filter: normalised (area, kind, overlay). */
export const IdentityKey = named('IdentityKey', z.object({ area: z.string(), kind: ScreenKind, overlay: z.string().nullable() }));
export type IdentityKey = z.infer<typeof IdentityKey>;

/** Pointer to a vector in a sqlite-vec table. Vectors themselves are not part of API payloads. */
export const EmbeddingRef = named(
  'EmbeddingRef',
  z.object({
    table: z.enum(['vec_observations', 'vec_flow_intents', 'vec_findings']),
    rowid: z.number().int().positive(),
    /** Embedder model id; a different embedder means a different table generation. */
    model: z.string(),
    dims: z.number().int().positive(),
  }),
);
export type EmbeddingRef = z.infer<typeof EmbeddingRef>;

/** Scroll position at capture, so scrolled views stay the same screen (spec §20). */
export const ScrollState = named(
  'ScrollState',
  z.object({
    /** 0 = top/left. Fraction of the scrollable extent when known, else null. */
    vertical: z.number().min(0).max(1).nullable(),
    horizontal: z.number().min(0).max(1).nullable(),
  }),
);
export type ScrollState = z.infer<typeof ScrollState>;

/** Raw, immutable: one screenshot that was described (or skipped as identical) and embedded. */
export const ScreenObservation = named(
  'ScreenObservation',
  z.object({
    id: id('observation'),
    project_id: id('project'),
    session_id: id('session'),
    step_id: id('step'),
    /** Which screenshot of the step: the after-shot, or a Midscene plan screenshot where navigation happened. */
    source: z.enum(['after_act', 'look', 'plan_screenshot', 'route_check', 'repro']),
    substep_index: z.number().int().nonnegative().nullable(),
    captured_at: Timestamp,
    image: ImageRef,
    /** 64-bit perceptual hash, hex. Used for the identical-screenshot skip. */
    phash: z.string().regex(/^[0-9a-f]{16}$/),
    /** When the describe call was skipped, the observation reuses this earlier observation's description. */
    description_from: id('observation').nullable(),
    description: ScreenDescription,
    identity_key: IdentityKey,
    /** The string that was embedded: normalised core structural fields (area, kind, title, nav, overlay, regions). */
    canonical_text: z.string(),
    embedding: EmbeddingRef.nullable(),
    scroll: ScrollState,
    /** Build the observation was captured on; "changed in build X" detection compares across builds. */
    build_id: z.string().nullable(),
  }),
);
export type ScreenObservation = z.infer<typeof ScreenObservation>;

// ----------------------------------------------- derived -------------------------------------------------------

/** One full or incremental recompute of the derived layer. Derived rows point at the derivation that wrote them. */
export const Derivation = named(
  'Derivation',
  z.object({
    id: id('derivation'),
    project_id: id('project'),
    reason: z.enum(['incremental', 'correction', 'matcher_change', 'manual']),
    matcher_version: z.string(),
    embedder_model: z.string(),
    match_threshold: z.number(),
    started_at: Timestamp,
    finished_at: Timestamp.nullable(),
    /** Increments with every derivation; the dashboard refetches the map when it changes. */
    map_version: z.number().int().positive(),
  }),
);
export type Derivation = z.infer<typeof Derivation>;

export const Screen = named(
  'Screen',
  z.object({
    id: id('screen'),
    project_id: id('project'),
    name: z.string(),
    name_source: z.enum(['auto', 'user', 'seed']),
    identity_key: IdentityKey,
    /** The observation whose description is this screen's canonical; new observations are compared against it. */
    canonical_observation_id: id('observation').nullable(),
    canonical_text: z.string(),
    thumbnail: ImageRef.nullable(),
    visit_count: z.number().int().nonnegative(),
    observation_count: z.number().int().nonnegative(),
    first_seen_at: Timestamp.nullable(),
    last_seen_at: Timestamp.nullable(),
    /** Coverage of long screens: which scroll bands (0-based tenths of the extent) have been seen. */
    regions_seen: z.array(z.number().int().min(0).max(9)),
    has_unseen_scroll: z.boolean(),
    /** From the code-discovery seed map and not yet reached. */
    seed_only: z.boolean(),
    changed_in_build: z.string().nullable(),
    derivation_id: id('derivation'),
  }),
);
export type Screen = z.infer<typeof Screen>;

/** Derived: current assignment of an observation to a screen. */
export const ScreenMember = named(
  'ScreenMember',
  z.object({
    observation_id: id('observation'),
    screen_id: id('screen'),
    method: z.enum(['exact_key', 'route_prediction', 'embedding', 'grey_zone', 'new', 'correction']),
    similarity: z.number().nullable(),
    derivation_id: id('derivation'),
  }),
);
export type ScreenMember = z.infer<typeof ScreenMember>;

/** Edge: (screen, action with relevant input) → outcome screen. Determinism says one outcome per edge. */
export const Transition = named(
  'Transition',
  z.object({
    id: id('transition'),
    project_id: id('project'),
    from_screen_id: id('screen'),
    to_screen_id: id('screen'),
    /** Normalised action including its relevant input, e.g. `tap "Save" with empty name`. */
    action: z.string(),
    action_kind: z.enum(['tap', 'input', 'key', 'scroll', 'hover', 'drag', 'back', 'other']),
    /** Atomic replay for route_to(): Midscene YAML flow entries from the best recent traversal. */
    replay: z.array(z.record(z.string(), z.unknown())),
    traversals: z.number().int().positive(),
    /** Distinct outcome screens seen for (from, action). >1 under identical signals is a finding candidate. */
    outcome_count: z.number().int().positive(),
    nondeterministic: z.boolean(),
    first_step_id: id('step'),
    last_step_id: id('step'),
    last_seen_at: Timestamp,
    derivation_id: id('derivation'),
  }),
);
export type Transition = z.infer<typeof Transition>;

/** Flow: structural (screen sequence + action kinds) plus intent (one-line goal, embedded). */
export const Flow = named(
  'Flow',
  z.object({
    id: id('flow'),
    project_id: id('project'),
    intent: z.string(),
    intent_embedding: EmbeddingRef.nullable(),
    screen_ids: z.array(id('screen')).min(1),
    action_kinds: z.array(z.string()),
    times_covered: z.number().int().nonnegative(),
    last_covered_at: Timestamp.nullable(),
    /** Sessions in which this flow was observed. */
    session_ids: z.array(id('session')),
    derivation_id: id('derivation'),
  }),
);
export type Flow = z.infer<typeof Flow>;

// ----------------------------------------------- corrections ---------------------------------------------------

/**
 * Raw: a user correction. Corrections are anchored on observation ids (stable, raw) rather than screen ids
 * (derived, may change on recompute), so they replay correctly on every recompute.
 */
export const MapCorrection = named(
  'MapCorrection',
  z.object({
    id: id('correction'),
    project_id: id('project'),
    created_at: Timestamp,
    created_by: z.string(),
    /** Undone corrections stay in history but are skipped on recompute. */
    undone_at: Timestamp.nullable(),
    change: z.discriminatedUnion('kind', [
      z.object({
        kind: z.literal('merge'),
        /** One observation from each screen to merge. The first one's screen survives. */
        anchor_observation_ids: z.array(id('observation')).min(2),
        name: z.string().nullable(),
        screen_ids_at_time: z.array(id('screen')),
      }),
      z.object({
        kind: z.literal('split'),
        /** Each group becomes its own screen; members not listed stay with the first group. */
        groups: z.array(z.array(id('observation')).min(1)).min(2),
        names: z.array(z.string()).nullable(),
        screen_id_at_time: id('screen'),
      }),
      z.object({
        kind: z.literal('rename'),
        anchor_observation_id: id('observation'),
        name: z.string().min(1),
        screen_id_at_time: id('screen'),
      }),
    ]),
  }),
);
export type MapCorrection = z.infer<typeof MapCorrection>;

/** Derived: an observation the matcher was unsure about, on the user's review list. */
export const UncertainPair = named(
  'UncertainPair',
  z.object({
    id: id('uncertainPair'),
    project_id: id('project'),
    observation_id: id('observation'),
    candidate_screen_id: id('screen'),
    assigned_screen_id: id('screen'),
    similarity: z.number(),
    /** What the grey-zone vision check said: the picked candidate or "none of these". */
    grey_zone_choice: z.enum(['candidate', 'none', 'not_run']),
    status: z.enum(['open', 'resolved_same', 'resolved_different']),
    /** The correction created when the user resolved it as "same". */
    resolution_correction_id: id('correction').nullable(),
    created_at: Timestamp,
    derivation_id: id('derivation'),
  }),
);
export type UncertainPair = z.infer<typeof UncertainPair>;

export const MapSnapshot = named(
  'MapSnapshot',
  z.object({
    project_id: id('project'),
    map_version: z.number().int().nonnegative(),
    derivation: Derivation.nullable(),
    screens: z.array(Screen),
    transitions: z.array(Transition),
    flows: z.array(Flow),
    open_uncertain_pairs: z.number().int().nonnegative(),
    active_claims: z.array(Claim),
    /**
     * Who derives this map: `control` (its matcher; Re-run matching and map edits work) or `engine` (the engine
     * serves it; control can't rebuild or edit it). Missing from an older control, which always derives it itself.
     */
    derived_by: z.enum(['control', 'engine']).optional(),
  }),
);
export type MapSnapshot = z.infer<typeof MapSnapshot>;
