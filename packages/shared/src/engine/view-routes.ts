// The engine's read views for the dashboard (docs/reference/engine-contract.md#view-routes): what an act did on the
// screen, the elements the engine knows on a screen, and how a screen changed between two visits. Control proxies them
// to the dashboard (Live feed, session player, Map) while the engine lists the matching capability; they are reads
// only, never on an agent's path.
//
// Kept in their own list, apart from ENGINE_ROUTES and ENGINE_MAP_ROUTES; all three go into engine-openapi.json.
import { z } from 'zod';
import { ImageRef, id, named, Rect, Timestamp } from '../common.js';
import type { EngineRouteDef } from '../route-def.js';
import { FactTimings, OutcomeClass, SettleResult } from './action-fact.js';
import { Code, EngineId, openEnum } from './open.js';
import { ENGINE_API_PREFIX } from './service.js';

const e = (p: string) => `${ENGINE_API_PREFIX}${p}`;
const projectQuery = z.object({ project_id: id('project') });

/** How sure the engine is, 0 to 1, and a code saying why (`identity_match:0.82`). Same shape as a lead's. */
export const ViewConfidence = named('ViewConfidence', z.object({ score: z.number().min(0).max(1), reason_code: Code }));
export type ViewConfidence = z.infer<typeof ViewConfidence>;

// ------------------------------------------------------------------------------------------------- act effects

/**
 * What a region on a frame shows: on the before frame, what was `clicked` and what was then `removed`; on the after
 * frame, what `changed` and what is `new`. Open: a newer engine may add kinds; a reader outlines an unknown kind plainly.
 */
export const EFFECT_REGION_KINDS = ['removed', 'changed', 'new', 'clicked'] as const;
export const EffectRegionKind = named('EffectRegionKind', openEnum(EFFECT_REGION_KINDS));
export type EffectRegionKind = z.infer<typeof EffectRegionKind>;

/** One outlined region: which frame it is on, where, and what it is. */
export const EffectRegion = named(
  'EffectRegion',
  z.object({
    kind: EffectRegionKind,
    frame: z.enum(['before', 'after']),
    /** In the frame's own pixels. */
    rect: Rect,
    /** Short label for the outline ("row 'Buy milk'"); null = none. */
    label: z.string().nullable(),
    element_id: EngineId.nullable(),
  }),
);
export type EffectRegion = z.infer<typeof EffectRegion>;

/** One thing the act did, as the engine recorded it (`element_removed`, `count_changed`, `navigated`, …). */
export const EffectRecord = named(
  'EffectRecord',
  z.object({
    kind: Code,
    /** One line in plain words ("Task count 4 → 3"). */
    summary: z.string().min(1),
    element_id: EngineId.nullable(),
  }),
);
export type EffectRecord = z.infer<typeof EffectRecord>;

/** `target`: what the act was on. `affected`: what changed because of it. Open: may grow. */
export const INVOLVED_ROLES = ['target', 'affected'] as const;

export const InvolvedElement = named(
  'InvolvedElement',
  z.object({ element_id: EngineId, label: z.string().min(1), role: openEnum(INVOLVED_ROLES) }),
);
export type InvolvedElement = z.infer<typeof InvolvedElement>;

/**
 * What one act did, measured on its frames: a one-line summary, how sure the engine is, the leads it raised from it,
 * the before and after frames with the regions to outline, the effect records, the timings and the elements involved.
 */
export const ActEffect = named(
  'ActEffect',
  z.object({
    fact_id: id('actionFact'),
    /** The step the act belonged to; null when it was part of none. */
    step_id: id('step').nullable(),
    /** The act's seq in its session. */
    seq: z.number().int().positive(),
    /** One line ("Removed the row 'Buy milk'"). */
    summary: z.string().min(1),
    outcome: OutcomeClass.nullable(),
    settle: SettleResult,
    confidence: ViewConfidence,
    /** Leads the engine raised from this act. */
    lead_ids: z.array(EngineId).default([]),
    before: ImageRef,
    after: ImageRef.nullable(),
    regions: z.array(EffectRegion).default([]),
    records: z.array(EffectRecord).default([]),
    timings: FactTimings,
    elements: z.array(InvolvedElement).default([]),
  }),
  'What one act did on the screen, as the engine measured it.',
);
export type ActEffect = z.infer<typeof ActEffect>;

/** A session's act effects, in seq order. */
export const ActEffectList = named('ActEffectList', z.object({ items: z.array(ActEffect) }));
export type ActEffectList = z.infer<typeof ActEffectList>;

// ------------------------------------------------------------------------------------------------- elements

/**
 * Where one part of an element's identity comes from: text read on the frame (`ocr`), the agent's description of it,
 * its visual `fingerprint`, or its `nesting` in another element ("icon in row"). Open: may grow.
 */
export const IDENTITY_SOURCES = ['ocr', 'agent_description', 'fingerprint', 'nesting'] as const;
export const IdentitySource = named('IdentitySource', openEnum(IDENTITY_SOURCES));
export type IdentitySource = z.infer<typeof IdentitySource>;

export const IdentityPart = named(
  'IdentityPart',
  z.object({ source: IdentitySource, value: z.string().min(1), score: z.number().min(0).max(1).nullable() }),
);
export type IdentityPart = z.infer<typeof IdentityPart>;

/** An element the engine knows on a screen, for a list: its label, kind, where it sits and how often it was used. */
export const ElementSummary = named(
  'ElementSummary',
  z.object({
    element_id: EngineId,
    label: z.string().min(1),
    /** What kind of control ("button", "icon", "row"); null = unknown. */
    kind: z.string().nullable(),
    /** On the screen's canonical frame; null when it isn't on it. */
    rect: Rect.nullable(),
    uses: z.number().int().nonnegative(),
    /** Leads raised on it. */
    deviations: z.number().int().nonnegative(),
  }),
);
export type ElementSummary = z.infer<typeof ElementSummary>;

export const ElementList = named('ElementList', z.object({ screen_id: id('screen'), items: z.array(ElementSummary) }));
export type ElementList = z.infer<typeof ElementList>;

/** One act on the element and what it did. */
export const ElementUse = named(
  'ElementUse',
  z.object({
    fact_id: id('actionFact'),
    session_id: id('session').nullable(),
    step_id: id('step').nullable(),
    acted_at: Timestamp,
    /** One line: what the act did. */
    effect: z.string().min(1),
    outcome: OutcomeClass.nullable(),
    confidence: ViewConfidence,
  }),
);
export type ElementUse = z.infer<typeof ElementUse>;

export const SimilarElement = named(
  'SimilarElement',
  z.object({
    element_id: EngineId,
    label: z.string().min(1),
    screen_id: id('screen').nullable(),
    screen_name: z.string().nullable(),
    score: z.number().min(0).max(1),
  }),
);
export type SimilarElement = z.infer<typeof SimilarElement>;

/** What using the element usually does, learned from its uses: "removes its row", 12 of 12. */
export const ElementPattern = named(
  'ElementPattern',
  z
    .object({
      id: EngineId,
      effect: z.string().min(1),
      seen: z.number().int().positive(),
      agreeing: z.number().int().nonnegative(),
    })
    .refine((p) => p.agreeing <= p.seen, { message: 'agreeing can not exceed seen', path: ['agreeing'] }),
);
export type ElementPattern = z.infer<typeof ElementPattern>;

/** A use that broke a pattern: the lead the engine raised about it. */
export const ElementDeviation = named(
  'ElementDeviation',
  z.object({ lead_id: EngineId, fact_id: id('actionFact'), summary: z.string().min(1), raised_at: Timestamp }),
);
export type ElementDeviation = z.infer<typeof ElementDeviation>;

export const ElementDetail = named(
  'ElementDetail',
  z.object({
    element_id: EngineId,
    project_id: id('project'),
    /** The screen it was last seen on; null = none in the map. */
    screen_id: id('screen').nullable(),
    label: z.string().min(1),
    kind: z.string().nullable(),
    /** A crop of the element from a recent frame; null = none. */
    image: ImageRef.nullable(),
    /** Each part of its identity with where it comes from. */
    identity: z.array(IdentityPart),
    /** Newest first. */
    uses: z.array(ElementUse),
    similar: z.array(SimilarElement),
    patterns: z.array(ElementPattern),
    /** Newest first. */
    deviations: z.array(ElementDeviation),
  }),
  'An element the engine knows: its identity and where each part comes from, its uses, similar elements, learned patterns and deviations.',
);
export type ElementDetail = z.infer<typeof ElementDetail>;

// ------------------------------------------------------------------------------------------------- revisits

const ChangeCounts = z.object({
  new: z.number().int().nonnegative(),
  vanished: z.number().int().nonnegative(),
  changed: z.number().int().nonnegative(),
  /** Of those, how many no earlier action explains. */
  unexplained: z.number().int().nonnegative(),
});

/** A later visit to a screen compared with the one before it, for a picker. */
export const RevisitSummary = named(
  'RevisitSummary',
  z.object({
    id: EngineId,
    screen_id: id('screen'),
    at: Timestamp,
    session_id: id('session').nullable(),
    previous_at: Timestamp,
    changes: ChangeCounts,
  }),
);
export type RevisitSummary = z.infer<typeof RevisitSummary>;

/** A screen's revisits, newest first. */
export const RevisitList = named('RevisitList', z.object({ screen_id: id('screen'), items: z.array(RevisitSummary) }));
export type RevisitList = z.infer<typeof RevisitList>;

/** One side of a revisit: the frame of that visit. */
export const ScreenVisit = named(
  'ScreenVisit',
  z.object({
    at: Timestamp,
    session_id: id('session').nullable(),
    observation_id: id('observation').nullable(),
    image: ImageRef,
  }),
);
export type ScreenVisit = z.infer<typeof ScreenVisit>;

export const REVISIT_CHANGE_KINDS = ['new', 'vanished', 'changed'] as const;
export const RevisitChangeKind = named('RevisitChangeKind', openEnum(REVISIT_CHANGE_KINDS));
export type RevisitChangeKind = z.infer<typeof RevisitChangeKind>;

/** The earlier act that explains a change ("Delete on row 'Buy milk' removed it"). */
export const ChangeCause = named(
  'ChangeCause',
  z.object({
    fact_id: id('actionFact'),
    session_id: id('session').nullable(),
    step_id: id('step').nullable(),
    acted_at: Timestamp,
    summary: z.string().min(1),
  }),
);
export type ChangeCause = z.infer<typeof ChangeCause>;

/**
 * One element that is new, vanished or changed since the last visit, outlined on the frame(s) it is on, with the
 * earlier act that explains it. `explained_by` null: nothing explains it; it is listed for review only, never a lead.
 */
export const RevisitChange = named(
  'RevisitChange',
  z.object({
    kind: RevisitChangeKind,
    element_id: EngineId.nullable(),
    label: z.string().min(1),
    /** On the last visit's frame; null for a new element. */
    last_rect: Rect.nullable(),
    /** On this visit's frame; null for a vanished element. */
    this_rect: Rect.nullable(),
    /** What changed, for `changed` ("3 → 2"); null otherwise. */
    detail: z.string().nullable(),
    explained_by: ChangeCause.nullable(),
    confidence: ViewConfidence,
  }),
);
export type RevisitChange = z.infer<typeof RevisitChange>;

export const Revisit = named(
  'Revisit',
  z.object({
    id: EngineId,
    screen_id: id('screen'),
    last: ScreenVisit,
    this: ScreenVisit,
    changes: z.array(RevisitChange),
  }),
  'A screen on a later visit next to the visit before it, with what changed and the earlier acts that explain it.',
);
export type Revisit = z.infer<typeof Revisit>;

// ------------------------------------------------------------------------------------------------- routes

const screenParams = z.object({ screen_id: id('screen') });

export const ENGINE_VIEW_ROUTES = [
  {
    method: 'get',
    path: e('/sessions/{session_id}/effects'),
    operationId: 'engineSessionEffects',
    summary: "What a session's acts did, in seq order",
    tag: 'engine',
    params: z.object({ session_id: id('session') }),
    query: projectQuery,
    response: ActEffectList,
  },
  {
    method: 'get',
    path: e('/map/screens/{screen_id}/elements'),
    operationId: 'engineScreenElements',
    summary: 'The elements the engine knows on a screen',
    tag: 'engine',
    params: screenParams,
    query: projectQuery,
    response: ElementList,
  },
  {
    method: 'get',
    path: e('/map/elements/{element_id}'),
    operationId: 'engineElement',
    summary: 'One element: identity, uses, similar elements, patterns, deviations',
    tag: 'engine',
    params: z.object({ element_id: EngineId }),
    query: projectQuery,
    response: ElementDetail,
  },
  {
    method: 'get',
    path: e('/map/screens/{screen_id}/revisits'),
    operationId: 'engineScreenRevisits',
    summary: "A screen's revisits, newest first",
    tag: 'engine',
    params: screenParams,
    query: projectQuery,
    response: RevisitList,
  },
  {
    method: 'get',
    path: e('/map/screens/{screen_id}/revisits/{revisit_id}'),
    operationId: 'engineScreenRevisit',
    summary: 'One revisit: last visit vs this visit, with what changed and why',
    tag: 'engine',
    params: screenParams.extend({ revisit_id: EngineId }),
    query: projectQuery,
    response: Revisit,
  },
] as const satisfies readonly EngineRouteDef[];
