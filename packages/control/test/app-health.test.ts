// Target-app health as the hosts see it: one row per app, from the supervisors' reports, an agent's failed reach at
// job start, and control's own probe only while no host has reported. A scripted supervisor on a real server for the
// wiring; the row logic on its own with a fake fetch. No network, no sleeps.
import type { AppHealthResult, HostControlMessage, ProjectConfig } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type AppEntry, AppHealthBook, appEntries, appLabel, jobApp, jobLaunch } from '../src/health/app-health.js';
import type { CheckDeps } from '../src/health/checks.js';
import { type AppFacts, checkApp } from '../src/health/checks-target.js';
import { ManualClock } from '../src/util/clock.js';
import { serverControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { FakeSupervisor, joinHost } from './helpers/fake-supervisor.js';

const IMAGE = 'registry.example.com/sample-app-rover:1.0.0';
const KEY = 'net:http://localhost:3000';
const NOW = '2026-12-02T10:00:00.000Z';

const project = (over: Partial<ProjectConfig> & { id: string; name: string }, target: Partial<ProjectConfig['target']> = {}) => {
  const p = fixtures().project;
  return { ...p, ...over, target: { ...p.target, ...target } } as ProjectConfig;
};
const result = (over: Partial<AppHealthResult> = {}): AppHealthResult => ({
  key: KEY,
  url: 'http://localhost:3000/',
  status: 'ok',
  http_status: 200,
  reason: null,
  latency_ms: 12,
  checked_at: NOW,
  via: 'probe',
  trigger: 'interval',
  ...over,
});
const refused = async () => {
  throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
};

describe('one row per app', () => {
  it('two projects on one app share its row; the path does not matter', () => {
    const a = project({ id: 'prj_aaaa', name: 'Shop' }, { ready: { kind: 'url', url: 'http://app-1:8080/health' } });
    const b = project({ id: 'prj_bbbb', name: 'Shop admin' }, { ready: { kind: 'url', url: 'http://APP-1:8080/' } });
    const c = project({ id: 'prj_cccc', name: 'Other' }, { ready: { kind: 'url', url: 'http://app-2:9000/' } });
    const apps = appEntries([a, b, c]);
    expect(apps.map((x) => [x.key, x.projects.map((p) => p.name)])).toEqual([
      ['net:http://app-1:8080', ['Shop', 'Shop admin']],
      ['net:http://app-2:9000', ['Other']],
    ]);
    expect(appLabel(apps[0]!)).toBe('app-1:8080');
  });

  it('each instance is an app; an app inside the agent has its own key; a window-title project has none', () => {
    const multi = project(
      { id: 'prj_aaaa', name: 'Shop' },
      {
        instances: [
          { id: 'one', url: 'http://app-1:8080', reset_url: null, reset_command: null, serves: 'all' },
          { id: 'two', url: 'http://app-2:8080', reset_url: null, reset_command: null, serves: 'all' },
        ],
      },
    );
    const inside = project(
      { id: 'prj_bbbb', name: 'Bundled' },
      { app_mode: 'inside_agent', ready: { kind: 'url', url: 'http://localhost:8080/' } },
    );
    const win = project({ id: 'prj_cccc', name: 'Desktop' }, { ready: { kind: 'window_title', title: 'App' } });
    const apps = appEntries([multi, inside, win]);
    expect(apps.map((x) => [x.key, x.inside_agent])).toEqual([
      ['net:http://app-1:8080', false],
      ['net:http://app-2:8080', false],
      ['inside:http://localhost:8080', true],
    ]);
    expect(appLabel(apps[2]!)).toBe('localhost:8080 inside the agent');
  });

  it("a job's launch names its instance, or the project's only app", () => {
    const p = project({ id: 'prj_aaaa', name: 'Shop' });
    expect(jobApp(p, { app_instance: { id: 'default', url: 'http://localhost:3000/' } })).toEqual({
      key: KEY,
      url: 'http://localhost:3000/',
      inside_agent: false,
    });
    expect(jobLaunch({ project: () => p }, { project_id: p.id, app_instance: null })).toEqual({
      env: { ROVERQA_APP_URL: 'http://localhost:3000/' },
      app: { key: KEY, url: 'http://localhost:3000/', inside_agent: false },
    });
    expect(
      jobLaunch(
        {
          project: () => {
            throw new Error('gone');
          },
        },
        { project_id: p.id, app_instance: null },
      ),
    ).toEqual({ env: {}, app: null });
  });
});

describe('the row', () => {
  const clock = new ManualClock(NOW);
  const deps = (fetch: CheckDeps['fetch'] = refused) => ({ clock, fetch }) as unknown as CheckDeps;
  const app: AppEntry = {
    key: KEY,
    url: 'http://localhost:3000/',
    inside_agent: false,
    projects: [{ project_id: 'prj_aaaa', name: 'Shop' }],
    noReset: [],
  };
  const host = (name: string, over: Partial<AppHealthResult> = {}) => ({ hostId: `hst_${name}`, hostName: name, result: result(over) });
  const facts = (over: Partial<AppFacts> = {}): AppFacts => ({ app, fresh: [], last: null, agent: null, watchers: 1, ...over });

  it('ok when every host reaches it, checked by the newest host, used by its projects', async () => {
    const r = await checkApp(deps(), facts({ fresh: [host('gpu-box'), host('buildbox')] }));
    expect(r).toMatchObject({
      status: 'ok',
      detail: 'answered 200 · 2 hosts reach it',
      metric: '12 ms',
      source: { by: 'host', name: 'gpu-box', at: NOW },
      used_by: [{ project_id: 'prj_aaaa', name: 'Shop' }],
    });
  });

  it('yellow when some hosts cannot reach it, red when none can', async () => {
    const down = { status: 'error' as const, http_status: null, reason: 'ECONNREFUSED', latency_ms: null };
    const some = await checkApp(deps(), facts({ fresh: [host('gpu-box', down), host('buildbox')] }));
    expect(some).toMatchObject({
      status: 'warn',
      detail: "gpu-box can't reach it (ECONNREFUSED); buildbox can",
      source: { name: 'gpu-box' },
    });
    expect(some.fix).toContain('curl -i http://localhost:3000/');
    const none = await checkApp(deps(), facts({ fresh: [host('gpu-box', { ...down, reason: 'answered 502', http_status: 502 })] }));
    expect(none).toMatchObject({ status: 'fail', detail: 'not reachable from gpu-box (answered 502)' });
  });

  it('an agent that could not reach it at job start turns it red', async () => {
    const agent = { name: 'gpu-box-3', jobId: 'job_0001', detail: 'ECONNREFUSED', at: NOW };
    const r = await checkApp(deps(), facts({ agent }));
    expect(r).toMatchObject({ status: 'fail', source: { by: 'agent', name: 'gpu-box-3' } });
    expect(r.detail).toBe('agent gpu-box-3 could not reach it at the start of job job_0001 (ECONNREFUSED)');
    expect((await checkApp(deps(), facts({ agent, fresh: [host('buildbox')] }))).status).toBe('warn');
  });

  it("without host reports, control's own probe: never yellow, and says no host checked it", async () => {
    const reached = await checkApp(
      deps(async () => new Response('ok')),
      facts(),
    );
    expect(reached).toMatchObject({ status: 'ok', source: { by: 'control', name: null } });
    expect(reached.detail).toBe('answered 200 to control · no host checked it yet');
    const unreachable = await checkApp(deps(), facts());
    expect(unreachable.status).toBe('unknown');
    expect(unreachable.detail).toBe(
      "no host checked it yet; control can't reach it itself (ECONNREFUSED), which is normal when it runs next to the agents",
    );
    expect(unreachable.fix).toBeNull();
    const noHosts = await checkApp(deps(), facts({ watchers: 0, last: host('gpu-box') }));
    expect(noHosts.detail).toMatch(/^no host checks apps yet; the last report, from gpu-box, is 0 s old; control can't reach it/);
    expect(noHosts.fix).toContain('Hosts');
    const bad = await checkApp(
      deps(async () => new Response('x', { status: 502 })),
      facts(),
    );
    expect(bad).toMatchObject({ status: 'unknown', detail: 'no host checked it yet; control got 502 from it' });
  });

  it('an app inside the agent is never probed by control', async () => {
    let calls = 0;
    const r = await checkApp(
      deps(async () => {
        calls++;
        return new Response('ok');
      }),
      facts({ app: { ...app, inside_agent: true } }),
    );
    expect(calls).toBe(0);
    expect(r).toMatchObject({ status: 'unknown', source: null });
    expect(r.detail).toContain('inside the agent container');
  });

  it('a Windows desktop project without a reset command still warns', async () => {
    const r = await checkApp(deps(), facts({ app: { ...app, noReset: ['Desktop'] }, fresh: [host('gpu-box')] }));
    expect(r).toMatchObject({ status: 'warn', detail: 'answered 200 · reset: none configured' });
    expect(r.fix).toContain('Desktop');
  });
});

describe('the book', () => {
  it('a host report counts for three intervals', () => {
    const clock = new ManualClock(NOW);
    const book = new AppHealthBook(() => clock.now().getTime(), 60_000);
    book.hostReport('hst_a', 'gpu-box', null, [result()]);
    expect(book.fresh(KEY)).toHaveLength(1);
    clock.advance(180_001);
    expect(book.fresh(KEY)).toHaveLength(0);
    expect(book.reports(KEY)).toHaveLength(1);
  });

  it("a host reaching the app after an agent's failure clears it; so does time", () => {
    const clock = new ManualClock(NOW);
    const book = new AppHealthBook(() => clock.now().getTime());
    book.agentFailure(KEY, { name: 'a', jobId: 'job_0001', detail: 'ECONNREFUSED', at: NOW });
    expect(book.agentFailureOf(KEY)).not.toBeNull();
    book.hostReport('hst_a', 'gpu-box', null, [result({ checked_at: '2026-12-02T10:00:01.000Z' })]);
    expect(book.agentFailureOf(KEY)).toBeNull();
    book.agentFailure(KEY, { name: 'a', jobId: 'job_0002', detail: 'ECONNREFUSED', at: '2026-12-02T10:00:02.000Z' });
    clock.advance(16 * 60_000);
    expect(book.agentFailureOf(KEY)).toBeNull();
  });

  it('sends the list to watch only when it changed, and waits for the answers to a check', async () => {
    const book = new AppHealthBook(() => Date.now());
    const watched: unknown[] = [];
    const asked: string[] = [];
    book.link = {
      watch: (targets) => watched.push(targets),
      check: (id) => {
        asked.push(id);
        queueMicrotask(() => book.hostReport('hst_a', 'gpu-box', id, [result()]));
        return 1;
      },
      watchers: () => 1,
    };
    const t = { key: KEY, url: 'http://localhost:3000/', inside_agent: false };
    book.watch([t]);
    const entry: AppEntry = { ...t, projects: [], noReset: [] };
    book.watch([entry]); // the same app, with more fields
    expect(watched).toHaveLength(1);
    expect(await book.checkNow([KEY], 5_000)).toBe(1);
    expect(asked).toHaveLength(1);
    book.link = { ...book.link, check: () => 0 };
    expect(await book.checkNow([KEY], 5_000)).toBe(0);
  });
});

describe('hosts report the app health', () => {
  let cleanup: (() => Promise<void>) | null = null;
  afterEach(async () => {
    await cleanup?.();
    cleanup = null;
  });

  async function connected(features?: string[]) {
    const srv = await serverControl({ fetch: refused });
    cleanup = srv.cleanup;
    const { hostId, credential } = await joinHost(srv.url, srv.apiToken, { name: 'buildbox', max_agents: 1, agent_image: IMAGE });
    const sup = new FakeSupervisor(srv.url, credential, hostId, features);
    expect((await sup.connect()).type).toBe('host.welcome');
    return { srv, ctl: srv.control, hostId, sup };
  }
  const row = async (ctl: Awaited<ReturnType<typeof connected>>['ctl']) =>
    ctl.health.report().checks.find((c) => c.id === `target:${KEY}`)!;

  it('a supervisor that checks apps gets the list, and its reports become the row', async () => {
    const { ctl, sup } = await connected(['app_health']);
    const watch = sup.waitFor((m) => m.type === 'apps.watch' && m.payload.targets.length > 0, true);
    let r = (await ctl.health.run(null, false)).checks.find((c) => c.id === `target:${KEY}`)!;
    expect(r.status).toBe('unknown');
    expect(r.detail).toMatch(/^no host checked it yet; control can't reach it itself/);
    const w = (await watch) as Extract<HostControlMessage, { type: 'apps.watch' }>;
    expect(w.payload).toEqual({ targets: [{ key: KEY, url: 'http://localhost:3000/', inside_agent: false }], interval_ms: 60_000 });

    sup.send('apps.health', { request_id: null, results: [result({ checked_at: new Date().toISOString() })] });
    await expect.poll(async () => (await row(ctl)).status).toBe('ok');
    r = await row(ctl);
    expect(r.source).toMatchObject({ by: 'host', name: 'buildbox' });
    expect(r.used_by).toEqual([{ project_id: 'prj_taskboard', name: fixtures().project.name }]);

    sup.send('apps.health', {
      request_id: null,
      results: [
        result({ status: 'error', http_status: null, reason: 'ENOTFOUND', latency_ms: null, checked_at: new Date().toISOString() }),
      ],
    });
    await expect.poll(async () => (await row(ctl)).status).toBe('fail');
    expect(ctl.health.summary().problems.map((p) => p.check_id)).toContain(`target:${KEY}`);
  });

  it("the row's Test asks the hosts and waits for their answer", async () => {
    const { ctl, sup } = await connected(['app_health']);
    await ctl.health.run(null, false);
    sup
      .waitFor((m) => m.type === 'apps.check')
      .then((m) => {
        const c = m as Extract<HostControlMessage, { type: 'apps.check' }>;
        expect(c.payload.keys).toEqual([KEY]);
        sup.send('apps.health', {
          request_id: c.payload.request_id,
          results: [result({ trigger: 'request', checked_at: new Date().toISOString() })],
        });
      });
    const r = (await ctl.health.run(`target:${KEY}`)).checks.find((c) => c.id === `target:${KEY}`)!;
    expect(r).toMatchObject({ status: 'ok', source: { by: 'host', name: 'buildbox' } });
  });

  it('an older supervisor gets no app frames', async () => {
    const { ctl, sup } = await connected();
    await ctl.health.run(null, false);
    expect(sup.received.filter((m) => m.type === 'apps.watch' || m.type === 'apps.check')).toEqual([]);
  });

  it("a job's launch names the app it tests", async () => {
    const { srv, sup } = await connected(['app_health']);
    const startWait = sup.waitFor((m) => m.type === 'agents.start', true);
    const run = await fetch(`${srv.url}/api/v1/projects/prj_taskboard/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${srv.apiToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }] }),
    });
    expect(run.status).toBe(201);
    const start = (await startWait) as Extract<HostControlMessage, { type: 'agents.start' }>;
    expect(start.payload.agents[0]!.app).toMatchObject({ key: KEY, inside_agent: false });
  });

  it('an agent that cannot reach the app at job start turns its row red', async () => {
    const { ctl } = await connected(['app_health']);
    await ctl.health.run(null, false);
    const job = { ...fixtures().jobs[0]!, status: 'blocked' as const, agent_id: null };
    ctl.bus.publish('prj_taskboard', {
      type: 'job.updated',
      job: {
        ...job,
        infra_error: {
          service: 'app',
          kind: 'network',
          http_status: null,
          provider_message: 'ECONNREFUSED',
          endpoint: 'http://localhost:3000/',
          retry_at: null,
          at: new Date().toISOString(),
        },
      },
    });
    await expect.poll(async () => (await row(ctl)).status).toBe('fail');
    expect((await row(ctl)).source).toMatchObject({ by: 'agent' });
  });
});
