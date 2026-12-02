// The circuit breaker and the budget preflight (docs/reference/infra-errors.md). Classes covered, each named in its test:
// - a provider out of credits (402) and a refused key (401): the run's queue is held until a resume or a passing preflight;
// - a rate limit or a server error: the job is blocked but the queue isn't held, and a run with nothing done ends
//   `infra_error`;
// - balance endpoints: an account balance (`/credits`), a key's spending limit (`/key`), a provider without one.
import type { InfraError } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { FetchFn } from '../src/health/checks.js';
import { balanceOf, budgetCheck, endpointsOf } from '../src/runs/preflight.js';
import type { DurableControlType } from '../src/runs/runs.js';
import { ManualClock } from '../src/util/clock.js';
import { appPerAgent, testControl } from './helpers/control.js';

const P = 'prj_taskboard';
const EP = 'vep_localgpu';
let t: ReturnType<typeof testControl>;
afterEach(() => t.close());

/** A balance endpoint: each path answers with a status and a JSON body; anything else is a 404. */
function provider(routes: Record<string, [number, unknown]>, seen: string[] = []): FetchFn {
  return async (url) => {
    seen.push(url);
    const path = new URL(url).pathname.replace(/^\/v1/, '');
    const [status, body] = routes[path] ?? [404, { error: 'not found' }];
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
}

const credits = (total: number, used: number): [number, unknown] => [200, { data: { total_credits: total, total_usage: used } }];

function refusal(kind: InfraError['kind'], over: Partial<InfraError> = {}): InfraError {
  const status = { budget: 402, auth: 401, rate_limit: 429, server: 503, timeout: null, network: null }[kind];
  return {
    service: 'vision',
    kind,
    http_status: status,
    provider_message: 'said so',
    endpoint: EP,
    retry_at: null,
    at: '2026-12-01T10:00:00.000Z',
    ...over,
  };
}

function setup(fetch: FetchFn = provider({})) {
  const clock = new ManualClock('2026-12-01T10:00:00.000Z');
  t = testControl({ clock, fetch });
  const ctl = t.ctl;
  appPerAgent(ctl);
  ctl.store.putProject({ ...ctl.store.project(P), reserve_verification_slots: 0 });
  ctl.runs.link = { isConnected: () => true, sendDurable: (_a: string, _t: DurableControlType, _p: unknown) => {} };
  const agent = (id: string) =>
    ctl.db
      .prepare(
        "INSERT INTO agents (id, name, platform, version, status, last_heartbeat_at, created_at) VALUES (?, ?, 'linux-container', '0.1.0', 'online', ?, ?)",
      )
      .run(id, id, clock.now().toISOString(), clock.now().toISOString());
  const start = (count: number) =>
    ctl.runs.startRun(P, {
      fleet: [{ persona_id: 'per_explorer', count, mode: { kind: 'discovery', end: { kind: 'manual' } } }],
    } as never);
  /** The agent of an assigned job ends it `blocked` with this refusal. */
  const block = (jobId: string, infra: InfraError) => {
    const job = ctl.store.job(jobId);
    ctl.runs.onJobStatus(job.agent_id!, jobId, 'blocked', `refused: ${infra.kind}`, infra);
  };
  return { ctl, clock, agent, start, block };
}

describe('the circuit breaker', () => {
  it('class: a provider out of credits (402) holds the run, its other jobs wait, Health names it', async () => {
    const { ctl, agent, start, block } = setup();
    agent('agt_a');
    const run = start(2);
    const [a, b] = ctl.store.jobsOfRun(run.id);
    expect([a!.status, b!.status]).toEqual(['assigned', 'queued']);
    block(a!.id, refusal('budget'));

    expect(ctl.store.job(a!.id)).toMatchObject({ status: 'blocked', infra_error: { kind: 'budget', http_status: 402 } });
    const held = ctl.store.run(run.id);
    expect(held).toMatchObject({ status: 'paused', end_reason: null, queue_hold: { job_id: a!.id, infra_error: { kind: 'budget' } } });
    // The freed agent doesn't take the run's other job: it waits with the reason.
    ctl.runs.tick();
    expect(ctl.store.job(b!.id).status).toBe('queued');
    expect(ctl.runs.waitReason(b!.id)).toMatchObject({ code: 'run_held', detail: expect.stringContaining('vision budget (402)') });

    const report = await ctl.health.run('queue');
    const row = report.checks.find((c) => c.id === 'queue')!;
    expect(row).toMatchObject({ status: 'fail', metric: '1 held', detail: expect.stringContaining(run.id) });
    expect(row.fix).toMatch(/Top up/);
  });

  it('class: a refused key (401) holds the run; Resume requeues the blocked job and the run goes on', async () => {
    const { ctl, agent, start, block } = setup();
    agent('agt_a');
    const run = start(1);
    const [a] = ctl.store.jobsOfRun(run.id);
    block(a!.id, refusal('auth'));
    // The run's only job is blocked, yet the run doesn't end: it waits for the resume.
    expect(ctl.store.run(run.id)).toMatchObject({ status: 'paused', ended_at: null });

    const res = await t.call('POST', `/api/v1/runs/${run.id}/resume`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('running');
    expect(res.body.queue_hold ?? null).toBeNull();
    // Requeued and, with the agent free again, assigned on the same pass.
    expect(ctl.store.job(a!.id)).toMatchObject({ status: 'assigned', ended_at: null });
    expect(ctl.store.job(a!.id).infra_error ?? null).toBeNull();
    expect((await t.call('POST', `/api/v1/runs/${run.id}/resume`)).status).toBe(409);
  });

  it('class: a rate limit (429) blocks the job without holding the queue; a run with nothing done ends infra_error', () => {
    const { ctl, agent, start, block } = setup();
    agent('agt_a');
    const run = start(1);
    const [a] = ctl.store.jobsOfRun(run.id);
    block(a!.id, refusal('rate_limit'));
    expect(ctl.store.job(a!.id).status).toBe('blocked');
    expect(ctl.store.run(run.id)).toMatchObject({ status: 'failed', end_reason: 'infra_error' });
    expect(ctl.store.run(run.id).queue_hold ?? null).toBeNull();
  });

  it('class: a server error (503) on one job of two: the run still ends, completed by the other', () => {
    const { ctl, agent, start, block } = setup();
    agent('agt_a');
    agent('agt_b');
    const run = start(2);
    const [a, b] = ctl.store.jobsOfRun(run.id);
    block(a!.id, refusal('server'));
    ctl.runs.onJobStatus(ctl.store.job(b!.id).agent_id!, b!.id, 'completed', 'done');
    expect(ctl.store.run(run.id)).toMatchObject({ status: 'completed', end_reason: 'done' });
  });

  it('a stop lifts the hold and ends the run', () => {
    const { ctl, agent, start, block } = setup();
    agent('agt_a');
    const run = start(2);
    const [a] = ctl.store.jobsOfRun(run.id);
    block(a!.id, refusal('budget'));
    const stopped = ctl.runs.stopRun(run.id, 'by hand');
    expect(stopped.queue_hold ?? null).toBeNull();
    expect(['completed', 'failed', 'cancelled']).toContain(stopped.status);
  });

  it('auto-resume, class: a usage limit with a reset time resumes once the time has passed', async () => {
    const { ctl, clock, agent, start, block } = setup();
    agent('agt_a');
    const run = start(1);
    const [a] = ctl.store.jobsOfRun(run.id);
    block(a!.id, refusal('budget', { service: 'brain', endpoint: null, retry_at: '2026-12-01T11:00:00.000Z' }));
    expect(await ctl.runs.holds.autoResume()).toEqual([]);
    clock.advance(61 * 60_000);
    expect(await ctl.runs.holds.autoResume()).toEqual([run.id]);
    expect(ctl.store.run(run.id).queue_hold ?? null).toBeNull();
  });

  it('auto-resume, class: a topped-up account resumes; an empty one stays held with what the preflight found', async () => {
    let balance = 0;
    const { ctl, agent, start, block } = setup(async (url, init) => provider({ '/credits': credits(10, 10 - balance) })(url, init));
    agent('agt_a');
    const run = start(1);
    const [a] = ctl.store.jobsOfRun(run.id);
    block(a!.id, refusal('budget'));
    expect(await ctl.runs.holds.autoResume()).toEqual([]);
    expect(ctl.store.run(run.id).queue_hold).toMatchObject({ last_preflight: 'fail: balance $0.00: top up the provider account' });
    balance = 5;
    expect(await ctl.runs.holds.autoResume()).toEqual([run.id]);
    expect(ctl.store.job(a!.id).status).toBe('assigned');
  });
});

describe('the budget preflight', () => {
  const ep = { id: 'vep_a', name: 'A', base_url: 'https://models.example/api/v1/', min_balance_usd: 1 } as never;
  const at = '2026-12-01T10:00:00.000Z';

  it('class: an account balance (/credits): ok above the minimum, warn below it, fail at zero', async () => {
    const seen: string[] = [];
    const ok = await balanceOf(provider({ '/api/v1/credits': credits(20, 5) }, seen), 'https://models.example/api/v1/', 'k');
    expect(seen).toEqual(['https://models.example/api/v1/credits']);
    expect(budgetCheck(ep, ok, at)).toMatchObject({ status: 'ok', balance_usd: 15 });
    const low = await balanceOf(provider({ '/api/v1/credits': credits(20, 19.5) }), 'https://models.example/api/v1', 'k');
    expect(budgetCheck(ep, low, at)).toMatchObject({ status: 'warn', balance_usd: 0.5, detail: expect.stringContaining('below') });
    const none = await balanceOf(provider({ '/api/v1/credits': credits(20, 21) }), 'https://models.example/api/v1', 'k');
    expect(budgetCheck(ep, none, at)).toMatchObject({ status: 'fail', balance_usd: -1 });
  });

  it("class: a key's spending limit (/key), when /credits wants a management key", async () => {
    const f = provider({ '/api/v1/credits': [403, {}], '/api/v1/key': [200, { data: { limit: 10, limit_remaining: 4, usage: 6 } }] });
    expect(budgetCheck(ep, await balanceOf(f, 'https://models.example/api/v1', 'k'), at)).toMatchObject({ status: 'ok', balance_usd: 4 });
    const uncapped = provider({ '/api/v1/credits': [403, {}], '/api/v1/key': [200, { data: { limit: null, usage: 6 } }] });
    expect(budgetCheck(ep, await balanceOf(uncapped, 'https://models.example/api/v1', 'k'), at).status).toBe('unknown');
  });

  it('class: a refused key fails; a provider without a balance or not answering is unknown', async () => {
    const refused = provider({ '/api/v1/credits': [401, {}], '/api/v1/key': [401, {}] });
    expect(budgetCheck(ep, await balanceOf(refused, 'https://models.example/api/v1', 'bad'), at)).toMatchObject({ status: 'fail' });
    expect(budgetCheck(ep, await balanceOf(provider({}), 'http://127.0.0.1:8000/v1', 'k'), at).status).toBe('unknown');
    const down: FetchFn = async () => {
      throw new Error('connect ECONNREFUSED');
    };
    expect(budgetCheck(ep, await balanceOf(down, 'http://127.0.0.1:8000/v1', 'k'), at)).toMatchObject({ status: 'unknown' });
  });

  it("checks the project's insight endpoint and its fallback chain, once each", () => {
    const a = { id: 'vep_a', fallback_endpoint_id: 'vep_b' };
    const b = { id: 'vep_b', fallback_endpoint_id: 'vep_a' };
    expect(endpointsOf('vep_a', [a, b] as never).map((e) => e.id)).toEqual(['vep_a', 'vep_b']);
  });

  it('a run start is refused (409) while an endpoint is out of credits, allowed with a warning', async () => {
    let routes: Record<string, [number, unknown]> = { '/credits': credits(5, 5) };
    setup(async (url, init) => provider(routes)(url, init));
    const fleet = [{ persona_id: 'per_explorer', count: 1, mode: { kind: 'discovery', end: { kind: 'manual' } } }];
    const pre = await t.call('POST', `/api/v1/projects/${P}/runs/preflight`);
    expect(pre.body).toMatchObject({ ok: false, checks: [{ endpoint_id: EP, status: 'fail' }] });
    const refused = await t.call('POST', `/api/v1/projects/${P}/runs`, { fleet });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({ code: 'conflict', message: expect.stringContaining('budget preflight failed') });
    routes = { '/credits': credits(5, 4.5) };
    expect((await t.call('POST', `/api/v1/projects/${P}/runs/preflight`)).body).toMatchObject({ ok: true, checks: [{ status: 'warn' }] });
    expect((await t.call('POST', `/api/v1/projects/${P}/runs`, { fleet })).status).toBe(201);
  });
});
