// The engine's health row (Settings → Health), only while an engine is enabled (ControlConfig.engine).
import { type EngineCapability, type EngineSettings, engineHealthStatus } from '@roverqa/shared';
import { byRefSource } from '../credentials/refs.js';
import type { SecretStore } from '../credentials/store.js';
import type { EngineCheck } from '../engine/client.js';
import type { CheckResult } from './checks.js';

/** What the engine row reads (with CheckDeps, the HealthService deps). */
export interface EngineCheckDeps {
  secrets: Pick<SecretStore, 'resolve'>;
  /** The engine in control's config (ControlConfig.engine). Missing or disabled: no engine row. */
  engine?: () => EngineSettings;
  /** Probes the enabled engine (EngineClient.check). Missing: the row stays `unknown`. */
  engineCheck?: () => Promise<EngineCheck>;
}

const ENGINE_OFF_FIX =
  'To hide this row, turn the engine off (unset ROVERQA_ENGINE_URL, or engine.enabled: false in the config file) and restart control';

/**
 * The engine row (only while `engine.enabled`): control's probe of it (EngineClient.check: hello, then GET /health),
 * its status from engineHealthStatus. Fail when the token reference doesn't resolve on control, since every call
 * needs it; when the engine doesn't answer; or when the two share no contract version.
 */
export async function checkEngine(d: EngineCheckDeps): Promise<CheckResult> {
  const e = d.engine?.();
  if (!e?.enabled || !e.url || !e.token_ref) return { status: 'unknown', detail: 'engine disabled', metric: null };
  const origin = new URL(e.url).origin;
  if (!d.secrets.resolve(e.token_ref))
    return {
      status: 'fail',
      detail: `engine at ${origin}: its token ${e.token_ref} is not set`,
      metric: null,
      fix: byRefSource(e.token_ref, {
        secret: (name) => `Settings → Secrets → add ${name} (the engine's token)`,
        env: (name) => `Set ${name} in control's environment (deploy/.env), then restart control`,
      }),
    };
  if (!d.engineCheck) return { status: 'unknown', detail: `engine at ${origin}: not probed`, metric: null };
  const c = await d.engineCheck();
  const status = engineHealthStatus(c) ?? 'unknown';
  // Answers, but on no contract version control speaks: say so first, then which versions each side speaks.
  const mismatch = c.reachable && c.contract_version === null;
  const speaks = c.detail.match(/the engine speaks contract [^)]+/)?.[0] ?? c.detail;
  const detail = `engine at ${origin}: ${mismatch ? `version mismatch: ${speaks}` : c.detail}${offers(c.capabilities)}`;
  if (status === 'ok') return { status, detail, metric: c.contract_version ? `contract v${c.contract_version}` : null };
  const fix = !c.reachable
    ? `curl -sS ${origin}/engine/v1/health -H "authorization: Bearer $TOKEN"   # check the engine runs and control can reach it. ${ENGINE_OFF_FIX}`
    : mismatch
      ? `Upgrade the engine or control so they share a contract version. ${ENGINE_OFF_FIX}`
      : `See the engine's own logs. ${ENGINE_OFF_FIX}`;
  return { status, detail, metric: null, fix };
}

/**
 * What control doesn't take from the engine, and why: an engine that doesn't list a capability (an older one) leaves
 * that part to control. Not a fault: the row's status stays as the engine reports it.
 */
function offers(caps: readonly EngineCapability[] | null): string {
  if (!caps) return '';
  if (!caps.includes('map')) return ". Control keeps its own map: the engine doesn't offer the map capability";
  if (!caps.includes('steering')) return ". Control steers over the engine's map itself: the engine doesn't offer the steering capability";
  return '';
}
