// C4: a lead (docs/reference/engine-contract.md#lead). What an engine raises as a suspect, with the facts behind it:
// the action, the state before it, what was expected and on what basis, what was observed and measured, the evidence
// frames, how confident it is and which oracle layer said so.
//
// A lead does not open a new path: control turns it into a SuspectReport with `lead` set and stores it through the
// existing `finding.suspect` path (Findings.storeSuspect), so gate, triage, dedupe and filing stay where they are.
import { z } from 'zod';
import { ImageRef, id, named, Timestamp } from '../common.js';
import { FactAction } from './action-fact.js';

/** A snake_case code a machine can group on (`consistent_history`, `rule_limit_exceeded`). */
const Code = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'expected a snake_case code');

/** Which oracle said the effect was wrong. */
export const ORACLE_LAYERS = ['ruleset', 'app_vs_itself', 'intuition'] as const;
export const OracleLayer = named('OracleLayer', z.enum(ORACLE_LAYERS));
export type OracleLayer = z.infer<typeof OracleLayer>;

/** How closely the state before the action matched the history the expectation comes from. */
export const MATCH_LEVELS = ['same_state', 'same_screen', 'same_area'] as const;
export const MatchLevel = named('MatchLevel', z.enum(MATCH_LEVELS));
export type MatchLevel = z.infer<typeof MatchLevel>;

/**
 * The oracle and its basis:
 * - `ruleset`: a written rule was broken; `rule_id` and the `limit` it sets (e.g. 1000 ms).
 * - `app_vs_itself`: the same action from a matching state did something else before; `history` counts how often it
 *   was seen and how often it agreed with the expectation.
 * - `intuition`: no rule and no history, only a judgement; `question` is the yes/no visual question a replay asks.
 */
export const LeadOracle = named(
  'LeadOracle',
  z.discriminatedUnion('layer', [
    z.object({
      layer: z.literal('ruleset'),
      rule_id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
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

export const Lead = named(
  'Lead',
  z.object({
    /** Engine-generated; raising the same lead again is an idempotent upsert. */
    id: id('lead'),
    project_id: id('project'),
    /** The action fact that showed the effect. */
    fact_id: id('actionFact'),
    action: FactAction,
    /** The state before the action and the conditions that held (as plain statements). */
    before: z.object({
      screen_id: id('screen').nullable(),
      screen_name: z.string().nullable(),
      conditions: z.array(z.string()).default([]),
    }),
    expected: z.object({ effect: z.string().min(1) }),
    observed: z.object({
      effect: z.string().min(1),
      /** The number (or value) that shows it, e.g. `{ metric: 'response_ms', value: 4200, unit: 'ms' }`. */
      measurement: z.object({
        metric: Code,
        value: z.union([z.number(), z.string(), z.boolean()]).nullable(),
        unit: z.string().nullable(),
      }),
    }),
    /** Blob refs of the frames that show it: before and after the action, and any others in order. */
    evidence: z.object({ before: ImageRef, after: ImageRef.nullable(), frames: z.array(ImageRef).default([]) }),
    confidence: z.object({ score: z.number().min(0).max(1), reason_code: Code }),
    oracle: LeadOracle,
    raised_at: Timestamp,
  }),
  'What an engine raises as a suspect, with the facts that led to it.',
);
export type Lead = z.infer<typeof Lead>;
