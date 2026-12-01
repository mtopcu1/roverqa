// C9: the engine in control's config (docs/reference/engine-contract.md#settings). Off by default. When off, control
// neither calls the engine nor shows a health row for it, so an install without an engine looks exactly as before.
import { z } from 'zod';
import { named, SecretRef } from '../common.js';
import type { HealthStatus } from '../model/settings.js';
import type { EngineHealthState } from './service.js';

export const EngineSettings = named(
  'EngineSettings',
  z
    .object({
      enabled: z.boolean().default(false),
      /** The engine's base URL; routes live under ENGINE_API_PREFIX on it. Kept while disabled. */
      url: z.url().nullable().default(null),
      /** Bearer token control sends, as a reference (`env:NAME` / `secret:name`), never the value. */
      token_ref: SecretRef.nullable().default(null),
      /**
       * How long control waits for the engine to judge a round (POST /plans/{plan_id}/rounds, and each poll of its
       * status). Judging reads every attempt's frames, so it takes longer than the other calls (10 s). Missing:
       * DEFAULT_ENGINE_ROUND_TIMEOUT_MS.
       */
      round_timeout_ms: z
        .number()
        .int()
        .min(10_000)
        .max(30 * 60_000)
        .optional(),
    })
    .refine((e) => !e.enabled || (e.url !== null && e.token_ref !== null), {
      message: 'an enabled engine needs url and token_ref',
      path: ['enabled'],
    }),
  'The optional engine service control calls. Disabled by default.',
);
export type EngineSettings = z.infer<typeof EngineSettings>;

export const DEFAULT_ENGINE_SETTINGS: EngineSettings = { enabled: false, url: null, token_ref: null };

/** How long control waits for a round to be judged when `round_timeout_ms` is not set. */
export const DEFAULT_ENGINE_ROUND_TIMEOUT_MS = 120_000;

/** What control learned when it checked the engine. */
export interface EngineProbe {
  enabled: boolean;
  /** The engine's own answer (EngineHealth.status); null when it did not answer. */
  health: EngineHealthState | null;
  reachable: boolean;
  /** The negotiated contract version; null = the two share none. Missing = not negotiated yet. */
  contract_version?: number | null;
}

const ENGINE_HEALTH_STATUS: Record<EngineHealthState, HealthStatus> = { ok: 'ok', degraded: 'warn', down: 'fail' };

/**
 * The status of the `engine` health row, or null for no row: a disabled engine is skipped, never failing. An enabled
 * engine that doesn't answer, or shares no contract version with control, fails.
 */
export function engineHealthStatus(p: EngineProbe): HealthStatus | null {
  if (!p.enabled) return null;
  if (!p.reachable || p.health === null || p.contract_version === null) return 'fail';
  return ENGINE_HEALTH_STATUS[p.health];
}
