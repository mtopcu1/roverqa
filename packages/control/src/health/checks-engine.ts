// The engine's health row (Settings → Health), only while an engine is enabled (ControlConfig.engine).
import type { EngineSettings } from '@roverqa/shared';
import { byRefSource } from '../credentials/refs.js';
import type { SecretStore } from '../credentials/store.js';
import type { CheckResult } from './checks.js';

/** What the engine row reads (with CheckDeps, the HealthService deps). */
export interface EngineCheckDeps {
  secrets: Pick<SecretStore, 'resolve'>;
  /** The engine in control's config (ControlConfig.engine). Missing or disabled: no engine row. */
  engine?: () => EngineSettings;
}

/** Shown until control has an engine transport: the engine is configured, but nothing is sent to it yet. */
export const ENGINE_TRANSPORT_PENDING = 'engine configured, transport pending';

/**
 * The engine row (only while `engine.enabled`). Control doesn't call the engine yet, so the row says so: warn, with
 * the URL's origin. Fail when its token reference doesn't resolve on control, since every call will need it.
 */
export function checkEngine(d: EngineCheckDeps): CheckResult {
  const e = d.engine?.();
  if (!e?.enabled || !e.url || !e.token_ref) return { status: 'unknown', detail: 'engine disabled', metric: null };
  const origin = new URL(e.url).origin;
  if (!d.secrets.resolve(e.token_ref))
    return {
      status: 'fail',
      detail: `${ENGINE_TRANSPORT_PENDING} (${origin}); its token ${e.token_ref} is not set`,
      metric: null,
      fix: byRefSource(e.token_ref, {
        secret: (name) => `Settings → Secrets → add ${name} (the engine's token)`,
        env: (name) => `Set ${name} in control's environment (deploy/.env), then restart control`,
      }),
    };
  return {
    status: 'warn',
    detail: `${ENGINE_TRANSPORT_PENDING} (${origin}): control sends it nothing yet`,
    metric: null,
    fix: 'Nothing to fix yet. To hide this row, turn the engine off (unset ROVERQA_ENGINE_URL, or engine.enabled: false in the config file) and restart control',
  };
}
