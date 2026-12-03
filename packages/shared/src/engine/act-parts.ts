// The parts of an act that the engine's views name (view-routes.ts): how the screen came to rest, what the act did,
// and its timings. An act crosses as its inputs (records.ts); nothing here is sent by an agent.
import { z } from 'zod';
import { named, Timestamp } from '../common.js';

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
export const ActTimings = named(
  'ActTimings',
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
export type ActTimings = z.infer<typeof ActTimings>;
