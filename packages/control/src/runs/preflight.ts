// The budget preflight of a run (docs/reference/infra-errors.md#preflight): before a run starts, and while a run's
// queue is held, the balance of every vision endpoint its jobs may use is read from the provider. A balance at or below
// zero, or a refused key, refuses the run; one below the endpoint's `min_balance_usd` warns. A provider that offers no
// balance (a local server, a gateway without one) is `unknown` and never blocks.
//
// Balance endpoints, on the endpoint's base URL (the OpenAI-compatible root, e.g. `…/api/v1`):
// - `GET /credits` → `{ data: { total_credits, total_usage } }`: the account's balance. Some providers serve it only
//   to a management key and answer 401/403 to an inference key.
// - `GET /key` → `{ data: { limit, limit_remaining, usage } }`: the key's own spending limit; `limit: null` = no cap.
// The first that answers wins. The URL is never matched against a provider's host name: any endpoint that serves these
// shapes is checked.
import { type BudgetCheck, errorMessage, preflightOk, type RunPreflight, type VisionEndpoint } from '@roverqa/shared';
import type { SecretStore } from '../credentials/store.js';
import type { FetchFn } from '../health/checks.js';
import type { SettingsStore } from '../settings.js';
import type { RawStore } from '../store/raw.js';
import type { Clock } from '../util/clock.js';

/** One balance request; a provider that doesn't answer within this is `unknown`. */
export const BUDGET_CHECK_TIMEOUT_MS = 10_000;

const field = (x: unknown, key: string): unknown => (typeof x === 'object' && x !== null && key in x ? Reflect.get(x, key) : undefined);
const num = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) ? x : null);

/** What a balance endpoint said: a balance, a refused key, or nothing usable. */
type Balance = { kind: 'balance'; usd: number; source: string } | { kind: 'refused'; status: number } | { kind: 'none'; why: string };

/** `{data:{total_credits,total_usage}}` → remaining credits. */
function creditsOf(body: unknown): number | null {
  const d = field(body, 'data');
  const total = num(field(d, 'total_credits'));
  const used = num(field(d, 'total_usage'));
  return total === null || used === null ? null : total - used;
}

/** `{data:{limit,limit_remaining}}` → what the key may still spend; null when the key has no cap. */
function keyRemainingOf(body: unknown): number | null {
  const d = field(body, 'data');
  if (num(field(d, 'limit')) === null) return null;
  return num(field(d, 'limit_remaining'));
}

async function read(fetchFn: FetchFn, url: string, key: string | null): Promise<{ status: number; body: unknown }> {
  const res = await fetchFn(url, {
    headers: key ? { authorization: `Bearer ${key}` } : {},
    signal: AbortSignal.timeout(BUDGET_CHECK_TIMEOUT_MS),
  });
  const body: unknown = res.ok ? await res.json().catch(() => null) : null;
  return { status: res.status, body };
}

/** The endpoint's balance: `/credits`, then `/key` when `/credits` is refused or has no balance. */
export async function balanceOf(fetchFn: FetchFn, baseUrl: string, key: string | null): Promise<Balance> {
  const base = baseUrl.replace(/\/+$/, '');
  let refused: number | null = null;
  for (const [path, parse] of [
    ['/credits', creditsOf],
    ['/key', keyRemainingOf],
  ] as const) {
    let r: { status: number; body: unknown };
    try {
      r = await read(fetchFn, `${base}${path}`, key);
    } catch (e) {
      return { kind: 'none', why: `balance request failed: ${errorMessage(e)}` };
    }
    // A refusal on /credits may only mean it wants a management key; /key answers any valid key.
    if (r.status === 401 || r.status === 403) {
      if (path === '/key') refused = r.status;
      continue;
    }
    if (r.status >= 200 && r.status < 300) {
      const usd = parse(r.body);
      if (usd !== null) return { kind: 'balance', usd, source: path };
      continue;
    }
    if (r.status === 402) return { kind: 'balance', usd: 0, source: path };
  }
  // /key refused the key: the key itself is refused. Otherwise the provider shows no balance.
  return refused !== null ? { kind: 'refused', status: refused } : { kind: 'none', why: 'the provider offers no balance' };
}

const usd = (n: number) => `$${n.toFixed(2)}`;

/** The check of one endpoint from what its balance endpoint said. */
export function budgetCheck(ep: VisionEndpoint, b: Balance, at: string): BudgetCheck {
  const base = { endpoint_id: ep.id, endpoint_name: ep.name, min_balance_usd: ep.min_balance_usd, checked_at: at };
  if (b.kind === 'refused')
    return { ...base, status: 'fail', balance_usd: null, detail: `the provider refused the API key (${b.status}) on its balance endpoint` };
  if (b.kind === 'none') return { ...base, status: 'unknown', balance_usd: null, detail: b.why };
  if (b.usd <= 0) return { ...base, status: 'fail', balance_usd: b.usd, detail: `balance ${usd(b.usd)}: top up the provider account` };
  if (b.usd < ep.min_balance_usd)
    return { ...base, status: 'warn', balance_usd: b.usd, detail: `balance ${usd(b.usd)} is below the minimum ${usd(ep.min_balance_usd)}` };
  return { ...base, status: 'ok', balance_usd: b.usd, detail: `balance ${usd(b.usd)}` };
}

/** The vision endpoints a project's jobs may use: its insight endpoint, then the fallback chain (no endpoint twice). */
export function endpointsOf(insightId: string, all: readonly VisionEndpoint[]): VisionEndpoint[] {
  const out: VisionEndpoint[] = [];
  let id: string | null = insightId;
  while (id && !out.some((e) => e.id === id)) {
    const ep = all.find((e) => e.id === id);
    if (!ep) break;
    out.push(ep);
    id = ep.fallback_endpoint_id;
  }
  return out;
}

export class Preflight {
  constructor(
    private readonly d: {
      store: Pick<RawStore, 'project'>;
      settings: Pick<SettingsStore, 'get'>;
      secrets: Pick<SecretStore, 'resolve'>;
      clock: Clock;
      fetch: FetchFn;
      /**
       * Runs before the checks of a run that is about to start: control asks the engine for a fresh hello here, so
       * the checker written on the run is chosen on what the engine says now (checker/choice.ts). Never rejects.
       */
      beforeRun?: () => Promise<void>;
    },
  ) {}

  /** One endpoint's check. A key that isn't set is sent as none: the provider then answers like for a refused key. */
  async endpoint(ep: VisionEndpoint): Promise<BudgetCheck> {
    const b = await balanceOf(this.d.fetch, ep.base_url, this.d.secrets.resolve(ep.api_key_ref));
    return budgetCheck(ep, b, this.d.clock.now().toISOString());
  }

  /** The checks of every vision endpoint the project's jobs may use. */
  async project(projectId: string): Promise<RunPreflight> {
    const project = this.d.store.project(projectId);
    await this.d.beforeRun?.();
    const eps = endpointsOf(project.vision_roles.insight_endpoint_id, this.d.settings.get().vision_endpoints);
    const checks = await Promise.all(eps.map((ep) => this.endpoint(ep)));
    return { ok: preflightOk(checks), checks };
  }
}

/** Why a run is refused: each failing check, in one line. */
export function preflightRefusal(p: RunPreflight): string {
  const failing = p.checks.filter((c) => c.status === 'fail').map((c) => `${c.endpoint_name}: ${c.detail}`);
  return `budget preflight failed: ${failing.join(' · ')}`;
}
