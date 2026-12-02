// Control's engine client: hello and version negotiation (again after the engine forgets it), the bearer token from
// token_ref read per call, timeouts, retries with backoff on network errors / 429 / 5xx only, the circuit breaker,
// and answers checked against the contract. A fake engine served through fetch; no sockets.
import type { EngineSettings } from '@roverqa/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ENGINE_ROUND_JUDGING_MAX_MS,
  EngineCallError,
  EngineClient,
  type EngineClientOptions,
  HELLO_REFRESH_MS,
} from '../src/engine/client.js';
import { ManualClock } from '../src/util/clock.js';
import { FakeEngine, sampleFact } from './helpers/fake-engine.js';

let engine: FakeEngine;
let clock: ManualClock;
let sleeps: number[];
let settings: EngineSettings;
let tokens: Record<string, string>;
let logs: string[];

function client(o: Partial<EngineClientOptions> = {}) {
  return new EngineClient({
    settings: () => settings,
    resolveToken: (ref) => tokens[ref] ?? null,
    fetch: engine.fetch,
    clock,
    controlVersion: '9.9.9-test',
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.advance(ms);
    },
    log: (_l, msg) => logs.push(msg),
    ...o,
  });
}

beforeEach(() => {
  engine = new FakeEngine();
  clock = new ManualClock('2026-12-01T10:00:00.000Z');
  sleeps = [];
  logs = [];
  settings = { enabled: true, url: engine.baseUrl, token_ref: 'env:ROVERQA_ENGINE_TOKEN' };
  tokens = { 'env:ROVERQA_ENGINE_TOKEN': engine.token };
});

const err = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as EngineCallError;
  }
  throw new Error('expected a rejection');
};

describe('engine client: hello and versions', () => {
  it('says hello once, then sends the agreed version and the bearer token on every call, under the base path', async () => {
    const c = client();
    await c.ingestFacts([sampleFact()]);
    await c.leads('prj_taskboard', null);
    expect(engine.paths()).toEqual(['POST /hello', 'POST /facts', 'GET /leads?project_id=prj_taskboard&limit=100']);
    const [hello, facts] = engine.requests;
    expect(hello!.body).toEqual({ contract_version: 2, supported_versions: [1, 2], control_version: '9.9.9-test' });
    expect(hello!.headers['x-roverqa-engine-contract']).toBeUndefined();
    expect(facts!.headers).toMatchObject({ authorization: 'Bearer engine-token-1', 'x-roverqa-engine-contract': '1' });
    // Capabilities a newer engine lists are dropped; known ones kept.
    expect(c.agreed).toEqual({
      contract_version: 1,
      engine_version: 'fake-1.0.0',
      capabilities: [
        'action_facts',
        'leads',
        'verify_plans',
        'verify_reports',
        'map',
        'steering',
        'warning_dismiss',
        'plan_deadline',
        'ruleset',
      ],
    });
    expect(logs).toContain('engine contract agreed');
  });

  it('concurrent first calls share one hello', async () => {
    const c = client();
    await Promise.all([c.leads('prj_a', null), c.leads('prj_b', null), c.leads('prj_c', null)]);
    expect(engine.paths().filter((p) => p === 'POST /hello')).toHaveLength(1);
  });

  it('agrees again, once, when the engine has forgotten the version (it restarted)', async () => {
    const c = client();
    await c.leads('prj_a', null);
    engine.restart();
    await c.leads('prj_a', 'x');
    expect(engine.paths()).toEqual([
      'POST /hello',
      'GET /leads?project_id=prj_a&limit=100',
      expect.stringMatching(/^GET \/leads/),
      'POST /hello',
      expect.stringMatching(/^GET \/leads/),
    ]);
  });

  it('no common version: no_common_version, and nothing else is sent', async () => {
    engine.versions = [3, 4];
    const e = await err(client().ingestFacts([sampleFact()]));
    expect(e.code).toBe('no_common_version');
    expect(e.transient).toBe(false);
    expect(engine.paths()).toEqual(['POST /hello']);
  });

  it('an engine that speaks both versions agrees on the new one, and the routes of the old one still serve', async () => {
    engine.versions = [1, 2];
    const c = client();
    await c.ingestFacts([sampleFact()]);
    await c.leads('prj_taskboard', null);
    expect(c.agreed?.contract_version).toBe(2);
    expect(engine.paths()).toEqual(['POST /hello', 'POST /facts', 'GET /leads?project_id=prj_taskboard&limit=100']);
    expect(engine.requests[1]!.headers).toMatchObject({ 'x-roverqa-engine-contract': '2' });
  });

  it('an engine that lists the new version without the old one is not agreed with, and nothing else is sent', async () => {
    engine.versions = [2];
    await err(client().ingestFacts([sampleFact()]));
    expect(engine.paths().filter((p) => p !== 'POST /hello')).toEqual([]);
  });
});

describe('engine client: token and settings', () => {
  it('disabled or without a token: nothing is sent', async () => {
    tokens = {};
    expect((await err(client().leads('prj_a', null))).code).toBe('no_token');
    settings = { enabled: false, url: null, token_ref: null };
    expect((await err(client().leads('prj_a', null))).code).toBe('disabled');
    expect(engine.requests).toEqual([]);
  });

  it('reads the token on every call: a rotated secret applies without a restart', async () => {
    const c = client();
    await c.leads('prj_a', null);
    engine.token = 'engine-token-2';
    tokens['env:ROVERQA_ENGINE_TOKEN'] = 'engine-token-2';
    await c.leads('prj_a', null);
    expect(engine.requests.at(-1)!.headers.authorization).toBe('Bearer engine-token-2');
  });

  it('a wrong token is unauthorized, not retried, and never in the error text', async () => {
    tokens['env:ROVERQA_ENGINE_TOKEN'] = 'wrong-token-zzz';
    const e = await err(client().leads('prj_a', null));
    expect(e.code).toBe('unauthorized');
    expect(e.message).not.toContain('wrong-token-zzz');
    expect(engine.requests).toHaveLength(1);
  });
});

describe('engine client: timeouts and retries', () => {
  it('retries a network error, a 503 and a 429 with doubling backoff, honouring Retry-After', async () => {
    const c = client();
    await c.hello();
    engine.failOn = /^\/leads/;
    engine.failures = ['network', { status: 503, code: 'unavailable' }];
    await c.leads('prj_a', null);
    expect(sleeps).toEqual([250, 500]);
    engine.failures = [{ status: 429, code: 'unavailable', retryAfter: 4 }];
    await c.leads('prj_a', null);
    expect(sleeps).toEqual([250, 500, 4000]);
  });

  it('gives up after its attempts with the last error', async () => {
    const c = client();
    await c.hello();
    engine.failOn = /^\/facts/;
    engine.failures = [{ status: 500 }, { status: 502 }, { status: 500, code: 'internal' }, { status: 500 }];
    const e = await err(c.ingestFacts([sampleFact()]));
    expect(e).toMatchObject({ code: 'internal', status: 500 });
    expect(engine.paths().filter((p) => p === 'POST /facts')).toHaveLength(3);
  });

  it('a 4xx (other than a forgotten version) is not retried', async () => {
    const c = client();
    await c.hello();
    engine.failOn = /^\/plans/;
    engine.failures = [{ status: 409, code: 'conflict' }];
    expect((await err(c.report('plan-1'))).code).toBe('conflict');
    expect(sleeps).toEqual([]);
  });

  it('a request with no answer is cut off after the timeout', async () => {
    const c = client({ timeoutMs: 20, attempts: 1 });
    await c.hello();
    engine.failOn = /^\/leads/;
    engine.failures = ['hang'];
    const e = await err(c.leads('prj_a', null));
    expect(e.code).toBe('timeout');
    expect(e.transient).toBe(true);
  });

  it('an answer that is not the contract is bad_response, not trusted', async () => {
    const c = client();
    await c.hello();
    engine.failOn = /^\/leads/;
    engine.failures = ['garbage'];
    expect((await err(c.leads('prj_a', null))).code).toBe('bad_response');
  });

  it('refuses more than one batch of facts in a call', async () => {
    const facts = Array.from({ length: 501 }, (_, i) => sampleFact({ id: `afc_bulk${String(i).padStart(5, '0')}` }));
    expect(() => client().ingestFacts(facts)).toThrow(RangeError);
  });
});

describe('engine client: circuit breaker', () => {
  it('opens after repeated failed calls, sends nothing while open, tries once after the cool-down, closes on success', async () => {
    const c = client({ attempts: 1, breakerThreshold: 3, breakerCooldownMs: 30_000 });
    await c.hello();
    engine.failOn = /^\/leads/;
    engine.failures = ['network', 'network', 'network'];
    for (let i = 0; i < 3; i++) await err(c.leads('prj_a', null));
    expect(c.breaker()).toBe('open');
    expect(logs).toContain('engine circuit open');
    const sent = engine.requests.length;
    const open = await err(c.leads('prj_a', null));
    expect(open.code).toBe('circuit_open');
    expect(engine.requests.length).toBe(sent);

    clock.advance(30_000);
    expect(c.breaker()).toBe('half_open');
    engine.failures = ['network'];
    await err(c.leads('prj_a', null));
    expect(c.breaker()).toBe('open');

    clock.advance(30_000);
    await c.leads('prj_a', null);
    expect(c.breaker()).toBe('closed');
    expect(logs).toContain('engine answers again: circuit closed');
  });

  it('a 4xx answer does not count towards the breaker', async () => {
    const c = client({ attempts: 1, breakerThreshold: 2 });
    await c.hello();
    engine.failOn = /^\/plans/;
    engine.failures = [
      { status: 404, code: 'not_found' },
      { status: 404, code: 'not_found' },
      { status: 404, code: 'not_found' },
    ];
    for (let i = 0; i < 3; i++) await err(c.report('plan-x'));
    expect(c.breaker()).toBe('closed');
  });
});

describe('engine client: check (the health probe)', () => {
  it('hello, then /health: reachable, its status and the agreed version', async () => {
    engine.status = 'degraded';
    const p = await client().check();
    expect(p).toMatchObject({ enabled: true, reachable: true, health: 'degraded', contract_version: 1, engine_version: 'fake-1.0.0' });
    expect(engine.paths()).toEqual(['POST /hello', 'GET /health']);
  });

  it('never throws: unreachable, or no common version', async () => {
    engine.failures = ['network'];
    expect(await client().check()).toMatchObject({ enabled: true, reachable: false, health: null });
    engine.versions = [7];
    expect(await client().check()).toMatchObject({ reachable: true, health: null, contract_version: null });
  });

  it('goes past an open breaker, and an answer closes it', async () => {
    const c = client({ attempts: 1, breakerThreshold: 1 });
    await c.hello();
    engine.failOn = /^\/leads/;
    engine.failures = ['network'];
    await err(c.leads('prj_a', null));
    expect(c.breaker()).toBe('open');
    expect((await c.check()).reachable).toBe(true);
    expect(c.breaker()).toBe('closed');
  });
});

it('EngineCallError.transient: no answer, 429 and 5xx only', () => {
  expect(new EngineCallError('network', '').transient).toBe(true);
  expect(new EngineCallError('unavailable', '', 503).transient).toBe(true);
  expect(new EngineCallError('bad_request', '', 400).transient).toBe(false);
  expect(new EngineCallError('version_unsupported', '', 400).transient).toBe(false);
});

describe('engine client: renewing the hello', () => {
  it('asks again every HELLO_REFRESH_MS, so a capability the engine adds shows up without a restart', async () => {
    engine.capabilities = ['action_facts', 'leads'];
    const c = client();
    await c.leads('prj_a', null);
    expect(c.serves('map')).toBe(false);

    engine.capabilities = ['action_facts', 'leads', 'map'];
    clock.advance(HELLO_REFRESH_MS - 1);
    await c.leads('prj_a', null);
    expect(engine.paths().filter((p) => p === 'POST /hello')).toHaveLength(1);
    expect(c.serves('map')).toBe(false);

    clock.advance(1);
    expect(c.agreed).toBeNull();
    await c.leads('prj_a', null);
    expect(engine.paths().filter((p) => p === 'POST /hello')).toHaveLength(2);
    expect(c.serves('map')).toBe(true);
    expect(logs).toContain('engine contract changed');
  });

  it('a renewal that changes nothing logs nothing', async () => {
    const c = client();
    await c.hello();
    clock.advance(HELLO_REFRESH_MS);
    await c.hello();
    expect(engine.paths()).toEqual(['POST /hello', 'POST /hello']);
    expect(logs.filter((l) => l.startsWith('engine contract'))).toEqual(['engine contract agreed']);
  });

  it('says hello again after a call the engine did not answer (a restart may bring another build)', async () => {
    const c = client({ attempts: 1 });
    await c.hello();
    engine.failOn = /^\/leads/;
    engine.failures = ['network'];
    await err(c.leads('prj_a', null));
    engine.capabilities = ['action_facts', 'leads', 'warning_dismiss'];
    await c.leads('prj_a', null);
    expect(engine.paths()).toEqual([
      'POST /hello',
      'GET /leads?project_id=prj_a&limit=100',
      'POST /hello',
      'GET /leads?project_id=prj_a&limit=100',
    ]);
    expect(c.serves('warning_dismiss')).toBe(true);
    expect(c.serves('map')).toBe(false);
  });

  it('an error answer is not a reconnect: no hello before the next call', async () => {
    const c = client({ attempts: 1 });
    await c.hello();
    engine.failOn = /^\/plans/;
    engine.failures = [{ status: 503, code: 'unavailable' }];
    await err(c.report('plan-x'));
    await c.leads('prj_a', null);
    expect(engine.paths().filter((p) => p === 'POST /hello')).toHaveLength(1);
  });

  it('keeps what the engine offered while a renewal fails', async () => {
    const c = client({ attempts: 1 });
    await c.hello();
    expect(c.serves('map')).toBe(true);
    clock.advance(HELLO_REFRESH_MS);
    engine.failOn = /^\/hello/;
    engine.failures = ['network'];
    await err(c.hello());
    expect(c.serves('map')).toBe(true);
  });

  it('the health probe renews a hello that is due', async () => {
    const c = client();
    await c.check();
    engine.capabilities = ['action_facts', 'leads', 'warning_dismiss'];
    clock.advance(HELLO_REFRESH_MS);
    const r = await c.check();
    expect(r.capabilities).toEqual(['action_facts', 'leads', 'warning_dismiss']);
  });
});

describe('engine client: judging a round', () => {
  const round = { strategy: 0, job_id: 'job_round0001', job_end: 'completed' as const, ended_at: '2026-12-01T10:00:00.000Z' };
  beforeEach(() => {
    engine.plans.set('plan-1', { req: {} as never, plan: { id: 'plan-1' } as never, attempts: [], rounds: [] });
    engine.nextFor = () => ({ next: 'run_strategy', strategy: 1 });
  });

  it('an engine with round_status judges in the background: control polls the status after the wait it asks for', async () => {
    engine.capabilities = [...engine.capabilities, 'round_status'];
    engine.judgingPolls = 3;
    engine.pollAfterMs = 1_500;
    const next = await client().roundEnded('plan-1', round);
    expect(next).toEqual({ next: 'run_strategy', strategy: 1 });
    expect(engine.plans.get('plan-1')!.rounds[0]).toMatchObject({ accept_judging: true });
    expect(engine.paths().filter((p) => p.includes('/rounds'))).toEqual([
      'POST /plans/plan-1/rounds',
      'GET /plans/plan-1/rounds/0',
      'GET /plans/plan-1/rounds/0',
      'GET /plans/plan-1/rounds/0',
    ]);
    expect(sleeps).toEqual([1_500, 1_500, 1_500]);
  });

  it('an older engine is never sent accept_judging and answers the round itself', async () => {
    engine.judgingPolls = 3;
    expect(await client().roundEnded('plan-1', round)).toEqual({ next: 'run_strategy', strategy: 1 });
    expect(engine.plans.get('plan-1')!.rounds[0]!.accept_judging).toBeUndefined();
  });

  it('a round slower than the other calls gets round_timeout_ms instead of the client timeout', async () => {
    settings = { ...settings, round_timeout_ms: 10_000 };
    const c = client({ timeoutMs: 20, attempts: 1 });
    await c.hello();
    engine.failOn = /\/rounds/;
    engine.slowMs = 60;
    expect(await c.roundEnded('plan-1', round)).toEqual({ next: 'run_strategy', strategy: 1 });
    // Any other call still has the client timeout.
    engine.failOn = /^\/leads/;
    expect((await err(c.leads('prj_a', null))).code).toBe('timeout');
  });

  it('a round still judging after ENGINE_ROUND_JUDGING_MAX_MS is a timeout', async () => {
    engine.capabilities = [...engine.capabilities, 'round_status'];
    engine.judgingPolls = 1_000;
    engine.pollAfterMs = 60_000;
    const e = await err(client().roundEnded('plan-1', round));
    expect(e.code).toBe('timeout');
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(ENGINE_ROUND_JUDGING_MAX_MS);
  });
});
