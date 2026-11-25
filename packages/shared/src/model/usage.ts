// Usage monitoring (spec §11 + §20) and discovery claims.
import { z } from 'zod';
import { id, named, Timestamp } from '../common.js';

/**
 * One model call (or a small batch of identical-purpose calls). Rover's own share is computed from these, not from
 * the coarse account percentages.
 */
export const UsageRecord = named(
  'UsageRecord',
  z.object({
    id: id('usage'),
    project_id: id('project'),
    at: Timestamp,
    source: z.enum(['brain', 'vision', 'embedder']),
    purpose: z.enum(['brain_turn', 'describe', 'plan', 'locate', 'grey_zone', 'symptom_check', 'mission_split', 'embed', 'repro_analysis']),
    model: z.string(),
    agent_id: id('agent').nullable(),
    job_id: id('job').nullable(),
    session_id: id('session').nullable(),
    persona_id: id('persona').nullable(),
    step_id: id('step').nullable(),
    vision_endpoint_id: id('visionEndpoint').nullable(),
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    cache_read_tokens: z.number().int().nonnegative(),
    cache_write_tokens: z.number().int().nonnegative(),
    image_count: z.number().int().nonnegative(),
    duration_ms: z.number().int().nonnegative(),
    /** List-price equivalent as reported by Claude Code (brain) or configured (cloud vision). null for local. */
    cost_usd: z.number().nonnegative().nullable(),
  }),
);
export type UsageRecord = z.infer<typeof UsageRecord>;

/**
 * Account-wide limit sample, as reported by Claude Code. Integer percents; `five_hour_pct` can be null when the
 * account exposes no 5-hour window. Includes the user's other Claude use; used for caps only.
 */
export const AccountLimitSample = named(
  'AccountLimitSample',
  z.object({
    id: id('limitSample'),
    at: Timestamp,
    source: z.enum(['oauth_usage', 'stream_rate_limit_event']),
    five_hour_pct: z.number().min(0).max(100).nullable(),
    seven_day_pct: z.number().min(0).max(100).nullable(),
    five_hour_resets_at: Timestamp.nullable(),
    seven_day_resets_at: Timestamp.nullable(),
  }),
);
export type AccountLimitSample = z.infer<typeof AccountLimitSample>;

/**
 * Discovery claim: a soft lease on an area so parallel agents spread out. Others may still enter a claimed area
 * (e.g. passing through), but steering deprioritises it. Leases expire unless renewed.
 */
export const Claim = named(
  'Claim',
  z.object({
    id: id('claim'),
    project_id: id('project'),
    job_id: id('job'),
    agent_id: id('agent'),
    /** Area name as in the map vocabulary (screen identity `area`). */
    area: z.string().min(1),
    screen_ids: z.array(id('screen')),
    created_at: Timestamp,
    expires_at: Timestamp,
    released_at: Timestamp.nullable(),
  }),
);
export type Claim = z.infer<typeof Claim>;
