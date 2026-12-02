// The engine's health rows (Settings → Health), only while an engine is enabled (ControlConfig.engine): the engine
// itself, and its parts as rows of their own (perception, the contract agreed, what it offers). All of them read one
// probe of the engine.
import {
  ENGINE_CAPABILITIES,
  type EngineCapability,
  type EngineHealthState,
  type EngineSettings,
  engineHealthStatus,
  type HealthStatus,
  SUPPORTED_ENGINE_CONTRACT_VERSIONS,
} from '@roverqa/shared';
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
  const p = await probe(d);
  if ('result' in p) return p.result;
  const { c, origin } = p;
  const status = engineHealthStatus(c) ?? 'unknown';
  // Answers, but on no contract version control speaks: say so first, then which versions each side speaks.
  const mismatch = c.reachable && c.contract_version === null;
  const detail = `engine at ${origin}: ${mismatch ? `version mismatch: ${speaks(c)}` : c.detail}${offers(c.capabilities)}`;
  if (status === 'ok') return { status, detail, metric: c.contract_version ? `contract v${c.contract_version}` : null };
  const fix = !c.reachable
    ? `curl -sS ${origin}/engine/v1/health -H "authorization: Bearer $TOKEN"   # check the engine runs and control can reach it. ${ENGINE_OFF_FIX}`
    : mismatch
      ? `Upgrade the engine or control so they share a contract version. ${ENGINE_OFF_FIX}`
      : `See the engine's own logs. ${ENGINE_OFF_FIX}`;
  return { status, detail, metric: null, fix };
}

/** The engine probed, or the engine row's result when there is nothing to probe (no token, no probe). */
async function probe(d: EngineCheckDeps): Promise<{ c: EngineCheck; origin: string } | { result: CheckResult }> {
  const e = d.engine?.();
  if (!e?.enabled || !e.url || !e.token_ref) return { result: { status: 'unknown', detail: 'engine disabled', metric: null } };
  const origin = new URL(e.url).origin;
  if (!d.secrets.resolve(e.token_ref))
    return {
      result: {
        status: 'fail',
        detail: `engine at ${origin}: its token ${e.token_ref} is not set`,
        metric: null,
        fix: byRefSource(e.token_ref, {
          secret: (name) => `Settings → Secrets → add ${name} (the engine's token)`,
          env: (name) => `Set ${name} in control's environment (deploy/.env), then restart control`,
        }),
      },
    };
  if (!d.engineCheck) return { result: { status: 'unknown', detail: `engine at ${origin}: not probed`, metric: null } };
  return { c: await d.engineCheck(), origin };
}

const speaks = (c: EngineCheck) => c.detail.match(/the engine speaks contract [^)]+/)?.[0] ?? c.detail;

/** A part row while the engine doesn't answer: the Engine row says why and how to fix it. */
const NO_ANSWER: CheckResult = { status: 'unknown', detail: "the engine doesn't answer: the Engine row says why", metric: null };

const PART_STATUS: Record<EngineHealthState, HealthStatus> = { ok: 'ok', degraded: 'warn', down: 'fail' };

/** The engine's perception (what it reads from frames, on its own CPU), as the engine reports it in GET /health. */
export async function checkPerception(d: EngineCheckDeps): Promise<CheckResult> {
  const p = await probe(d);
  if ('result' in p || !p.c.reachable) return NO_ANSWER;
  const part = p.c.components?.find((x) => x.name === 'perception');
  if (!part)
    return {
      status: 'unknown',
      detail: "the engine doesn't report its perception (an older engine: GET /health lists no components)",
      metric: null,
    };
  const status = PART_STATUS[part.status];
  const detail = `${part.detail || part.status} · runs on the engine's CPU`;
  return { status, detail, metric: part.metric ?? null, fix: status === 'ok' ? null : 'Check the engine logs for its perception workers' };
}

/** The contract version control and the engine agreed on, against the versions control speaks. */
export async function checkContract(d: EngineCheckDeps): Promise<CheckResult> {
  const p = await probe(d);
  if ('result' in p || !p.c.reachable) return NO_ANSWER;
  const ours = `control speaks v${SUPPORTED_ENGINE_CONTRACT_VERSIONS.join(', v')}`;
  const v = p.c.contract_version;
  if (v === null)
    return {
      status: 'fail',
      detail: `no common version: ${speaks(p.c)}; ${ours}`,
      metric: null,
      fix: `Upgrade the engine or control so they share a contract version. ${ENGINE_OFF_FIX}`,
    };
  return { status: 'ok', detail: `v${v} agreed (engine ${p.c.engine_version ?? 'unknown'}); ${ours}`, metric: `v${v}` };
}

/** What the engine offers of the capabilities control knows. One it doesn't offer is not a fault: control does without. */
export async function checkCapabilities(d: EngineCheckDeps): Promise<CheckResult> {
  const p = await probe(d);
  if ('result' in p || !p.c.capabilities) return NO_ANSWER;
  const caps = p.c.capabilities;
  const missing = ENGINE_CAPABILITIES.filter((x) => !caps.includes(x));
  const metric = `${ENGINE_CAPABILITIES.length - missing.length} of ${ENGINE_CAPABILITIES.length}`;
  if (!missing.length) return { status: 'ok', detail: `offers every capability control uses: ${caps.join(', ')}`, metric };
  return { status: 'ok', detail: `doesn't offer ${missing.join(', ')}: control does without them${offers(caps)}`, metric };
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
