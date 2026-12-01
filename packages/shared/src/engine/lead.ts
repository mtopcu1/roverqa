// C4: a lead (docs/reference/engine-contract.md#lead). What an engine raises, with the facts behind it: the action,
// the state before it, what was expected and on what basis, what was observed and measured, the evidence frames and
// timings, how confident it is and which oracle layer said so; and whether it is a suspect (verified automatically)
// or a warning (verified only once a user promotes it).
//
// A lead does not open a new path: control turns it into a SuspectReport with `lead` set and stores it through the
// existing `finding.suspect` path (Findings.storeSuspect), so gate, triage, dedupe and filing stay where they are.
import { z } from 'zod';
import { ImageRef, id, named, Timestamp } from '../common.js';
import { SEVERITIES, Severity } from '../model/findings.js';
import { FactAction, FactTimings, MatchLevel } from './action-fact.js';
import { Code, EngineId, isKnown, openEnum } from './open.js';

/** Which oracle said the effect was wrong. */
export const ORACLE_LAYERS = ['ruleset', 'app_vs_itself', 'intuition'] as const;
export const OracleLayer = named('OracleLayer', z.enum(ORACLE_LAYERS));
export type OracleLayer = z.infer<typeof OracleLayer>;

const HexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'expected a #rrggbb colour');

/** A rule id: the shipped ruleset's (`r-count`, `p-undo`) or a user's own. */
export const RuleId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'expected a rule id');

/**
 * The oracle and its basis:
 * - `ruleset`: a written rule was broken; `rule_id` and the `limit` it sets (e.g. 1000 ms).
 * - `app_vs_itself`: the same action from a matching state did something else before; `match_level` says how close
 *   the match was, `history` counts how often it was seen and how often it agreed with the expectation.
 * - `intuition`: no rule and no history, only a judgement; `question` is the yes/no visual question a replay asks.
 */
export const LeadOracle = named(
  'LeadOracle',
  z.discriminatedUnion('layer', [
    z.object({
      layer: z.literal('ruleset'),
      rule_id: RuleId,
      limit: z.object({ value: z.number(), unit: z.string().nullable() }),
    }),
    z.object({
      layer: z.literal('app_vs_itself'),
      match_level: MatchLevel,
      history: z
        .object({ seen: z.number().int().positive(), agreeing: z.number().int().nonnegative() })
        .refine((h) => h.agreeing <= h.seen, { message: 'agreeing can not exceed seen', path: ['agreeing'] }),
    }),
    z.object({ layer: z.literal('intuition'), question: z.string().min(1) }),
  ]),
);
export type LeadOracle = z.infer<typeof LeadOracle>;

/**
 * The view state on a screen that the same action can behave differently in. Every field is optional: an engine
 * fills what it tracks; `other` holds dimensions without a field of their own (`{ "density": "compact" }`).
 */
export const ViewState = named(
  'ViewState',
  z.object({
    filter: z.string().nullable().optional(),
    tab: z.string().nullable().optional(),
    sort: z.string().nullable().optional(),
    /** Scroll offset of the page, in CSS pixels. */
    scroll: z.object({ x: z.number().int(), y: z.number().int() }).nullable().optional(),
    /** The signed-in role ("admin", "viewer"); null = signed out. */
    role: z.string().nullable().optional(),
    other: z.record(z.string(), z.string()).optional(),
  }),
);
export type ViewState = z.infer<typeof ViewState>;

/**
 * The state right before an action, as a replay has to reach it: the screen (control's screen id, and the engine's
 * own state id when it has one), the overlay, the view state, the guessed causes (earlier facts that made the state)
 * and the conditions that held, as plain statements. A verification checks it reached this state before the trigger.
 */
export const BeforeState = named(
  'BeforeState',
  z.object({
    /** Control's screen id (the map's); null when the screen isn't in control's map. */
    screen_id: id('screen').nullable(),
    /** The engine's own id for this state. Missing = the engine keys states by `screen_id`. */
    state_id: EngineId.nullable().optional(),
    screen_name: z.string().nullable(),
    /** The dialog, menu or toast open over the screen; null = none. */
    overlay: z.string().nullable().optional(),
    view: ViewState.nullable().optional(),
    /** Earlier acts that made this state, best guess first. */
    causes: z
      .array(z.object({ fact_id: id('actionFact'), summary: z.string().nullable(), confidence: z.number().min(0).max(1).nullable() }))
      .default([]),
    conditions: z.array(z.string()).default([]),
  }),
);
export type BeforeState = z.infer<typeof BeforeState>;

/** The text and background colours a contrast measurement compared. */
export const MeasuredColors = named('MeasuredColors', z.object({ foreground: HexColor, background: HexColor }));
export type MeasuredColors = z.infer<typeof MeasuredColors>;

/**
 * `suspect`: goes to verification on its own (ruleset and intuition leads). `warning`: the app did something else
 * than it usually does (app_vs_itself); shown, verified only once a user promotes it. Missing = from the layer.
 */
export const LEAD_KINDS = ['suspect', 'warning'] as const;
export const LeadKind = named('LeadKind', z.enum(LEAD_KINDS));
export type LeadKind = z.infer<typeof LeadKind>;

/** Where a lead is: `open`, `promoted` (a user sent a warning to verification) or `dismissed`. Open: may grow. */
export const LEAD_STATUSES = ['open', 'promoted', 'dismissed'] as const;
export const LeadStatus = named('LeadStatus', openEnum(LEAD_STATUSES));
export type LeadStatus = z.infer<typeof LeadStatus>;

export const Lead = named(
  'Lead',
  z
    .object({
      /** Engine-generated; raising the same lead again is an idempotent upsert. */
      id: EngineId,
      project_id: id('project'),
      /** The action fact that showed the effect. */
      fact_id: id('actionFact'),
      /** Missing = from the oracle layer (leadKind). */
      kind: LeadKind.optional(),
      /** Missing = open. */
      status: LeadStatus.optional(),
      /** When a user promoted the warning; set with status `promoted`. */
      promoted_at: Timestamp.nullable().optional(),
      /** How bad it would be. Missing = not judged; it then orders after every judged lead. */
      severity: Severity.nullable().optional(),
      action: FactAction,
      /** The state before the action. */
      before: BeforeState,
      expected: z.object({ effect: z.string().min(1) }),
      observed: z.object({
        effect: z.string().min(1),
        /** The number (or value) that shows it, e.g. `{ metric: 'response_ms', value: 4200, unit: 'ms' }`. */
        measurement: z.object({
          metric: Code,
          value: z.union([z.number(), z.string(), z.boolean()]).nullable(),
          unit: z.string().nullable(),
          /** Contrast measurements: the two colours measured (`#rrggbb`). Missing = not a colour measurement. */
          colors: MeasuredColors.nullable().optional(),
        }),
      }),
      /** Blob refs of the frames that show it (before and after the action, any others in order) and the act's timings. */
      evidence: z.object({
        before: ImageRef,
        after: ImageRef.nullable(),
        frames: z.array(ImageRef).default([]),
        timings: FactTimings.nullable().optional(),
      }),
      /** `reason_code` is a code with an optional value (`identity_match:0.82`). */
      confidence: z.object({ score: z.number().min(0).max(1), reason_code: Code }),
      oracle: LeadOracle,
      raised_at: Timestamp,
    })
    .superRefine((l, ctx) => {
      if (l.kind && l.kind !== layerKind(l.oracle.layer))
        ctx.addIssue({ code: 'custom', path: ['kind'], message: `a ${l.oracle.layer} lead is a ${layerKind(l.oracle.layer)}` });
      if (l.status === 'promoted' && leadKind(l) !== 'warning')
        ctx.addIssue({ code: 'custom', path: ['status'], message: 'only a warning is promoted; a suspect is verified anyway' });
    }),
  'What an engine raises as a suspect or a warning, with the facts that led to it.',
);
export type Lead = z.infer<typeof Lead>;

const layerKind = (layer: OracleLayer): LeadKind => (layer === 'app_vs_itself' ? 'warning' : 'suspect');

/** Suspect or warning: as sent, else from the oracle layer. */
export function leadKind(l: Pick<Lead, 'kind' | 'oracle'>): LeadKind {
  return l.kind ?? layerKind(l.oracle.layer);
}

/** Suspects go to verification on their own; warnings only once promoted; a dismissed lead never. */
export function leadGoesToVerification(l: Pick<Lead, 'kind' | 'oracle' | 'status'>): boolean {
  if (l.status === 'dismissed') return false;
  return leadKind(l) === 'suspect' || l.status === 'promoted';
}

/** Queue group of a lead that goes to verification: 0 promoted, 1 ruleset, 2 intuition. */
function queueGroup(l: Pick<Lead, 'status' | 'oracle'>): number {
  if (l.status === 'promoted') return 0;
  return l.oracle.layer === 'ruleset' ? 1 : 2;
}

const severityRank = (s: Severity | null | undefined) => (isKnown(SEVERITIES, s) ? SEVERITIES.indexOf(s) : SEVERITIES.length);

/**
 * Verification queue order (sort comparator): promoted leads, then ruleset hits, then intuition suspects; within a
 * group by severity (most severe first, unjudged last), then by confidence (highest first), then oldest first.
 */
export function compareLeadsForVerification(
  a: Pick<Lead, 'status' | 'oracle' | 'severity' | 'confidence' | 'raised_at'>,
  b: Pick<Lead, 'status' | 'oracle' | 'severity' | 'confidence' | 'raised_at'>,
): number {
  return (
    queueGroup(a) - queueGroup(b) ||
    severityRank(a.severity) - severityRank(b.severity) ||
    b.confidence.score - a.confidence.score ||
    Date.parse(a.raised_at) - Date.parse(b.raised_at)
  );
}
