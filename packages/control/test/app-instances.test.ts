// App instances (docs/app-modes.md#one-app-per-agent): listing, the dashboard's Check, and the shared helpers.
import { type AppInstance, appInstanceKey, appInstanceProblems, appInstances, type Job, type ProjectConfig } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppInstances, LOST_AGENT_MS } from '../src/runs/app-instances.js';
import { ManualClock } from '../src/util/clock.js';
import { appPerAgent, testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

const A1: AppInstance = {
  id: 'app-1',
  url: 'http://app-1:8080',
  reset_url: 'http://app-1:8080/__reset',
  reset_command: null,
  serves: 'all',
};
const A2: AppInstance = {
  id: 'app-2',
  url: 'http://app-2:8080',
  reset_url: 'http://app-2:8080/__reset',
  reset_command: null,
  serves: 'all',
};
const V: AppInstance = {
  id: 'verify',
  url: 'http://verify:8080',
  reset_url: 'http://verify:8080/__reset',
  reset_command: null,
  serves: 'verification',
};

describe('shared helpers', () => {
  const target = fixtures().project.target;

  it('one implicit instance from the ready URL and the project reset', () => {
    const t = { ...target, ready: { kind: 'url' as const, url: 'http://app:1/' }, reset_url: 'http://app:1/r', instances: [] };
    expect(appInstances(t)).toEqual([
      { id: 'default', url: 'http://app:1/', reset_url: 'http://app:1/r', reset_command: null, serves: 'all' },
    ]);
    expect(appInstances({ ...t, instances: [A1, V] })).toEqual([A1, V]);
    expect(appInstances({ ...t, app_mode: 'inside_agent', instances: [A1] })).toEqual([]);
    expect(appInstances({ ...t, ready: { kind: 'window_title', title: 'App' } })).toEqual([]);
  });

  it('one app = scheme, host and port', () => {
    expect(appInstanceKey('http://App-1:8080/x?y')).toBe(appInstanceKey('http://app-1:8080/'));
    expect(appInstanceKey('http://app-1:8080')).not.toBe(appInstanceKey('http://app-1:8081'));
  });

  it('flags lists that would let agents share an app or leave a job kind without one', () => {
    expect(appInstanceProblems([A1, A2, V])).toEqual([]);
    expect(appInstanceProblems([A1, { ...A2, id: 'app-1' }])[0]).toMatch(/used twice/);
    expect(appInstanceProblems([A1, { ...A2, url: 'http://APP-1:8080/other' }])[0]).toMatch(/same app/);
    expect(appInstanceProblems([V])[0]).toMatch(/discovery/);
    expect(appInstanceProblems([{ ...A1, serves: 'discovery' }])[0]).toMatch(/verification/);
  });
});

describe('AppInstances', () => {
  let t: ReturnType<typeof testControl>;
  const calls: string[] = [];
  let answers: Record<string, number | Error>;
  const P = fixtures().project.id;

  beforeEach(() => {
    calls.length = 0;
    answers = {};
    t = testControl({
      fetch: async (url, init) => {
        calls.push(`${init?.method ?? 'GET'} ${url}`);
        const a = answers[`${init?.method ?? 'GET'} ${url}`] ?? answers[url] ?? 200;
        if (a instanceof Error) throw a;
        return new Response('', { status: a });
      },
    });
    const p = t.ctl.store.project(P);
    t.ctl.store.putProject({ ...p, target: { ...p.target, app_mode: 'next_to_rover', instances: [A1, A2, V] } } as ProjectConfig);
  });
  afterEach(() => t.close());

  function holdingJob(instance: AppInstance, status: Job['status'] = 'running'): Job {
    const persona = t.ctl.store.project(P).personas[0]!;
    const job: Job = {
      id: `job_${instance.id.replace(/[^a-z0-9]/g, '')}0000000000000000000`.slice(0, 30),
      project_id: P,
      run_id: null,
      kind: 'discovery',
      persona_id: persona.id,
      mode: null,
      finding_id: null,
      agent_id: null,
      status,
      created_at: '2026-11-25T00:00:00.000Z',
      started_at: null,
      ended_at: null,
      outcome_summary: null,
      app_instance: { id: instance.id, url: instance.url },
    };
    t.ctl.store.putJob(job);
    return job;
  }

  it('lists every instance with the job holding it; ended jobs hold nothing', () => {
    const job = holdingJob(A1);
    holdingJob(A2, 'completed');
    const l = t.ctl.appInstances.list(P);
    expect(l.mode).toBe('next_to_rover');
    expect(l.instances.map((i) => [i.instance.id, i.job?.id ?? null])).toEqual([
      ['app-1', job.id],
      ['app-2', null],
      ['verify', null],
    ]);
    // The job row is the lease: reading it back keeps the instance as a record.
    expect(t.ctl.store.job(job.id).app_instance).toEqual({ id: 'app-1', url: A1.url });
  });

  it('Check resets the instance, then loads it', async () => {
    const r = await t.ctl.appInstances.check(P, 'app-1');
    expect(calls).toEqual([`POST ${A1.reset_url}`, `GET ${A1.url}`]);
    expect(r).toMatchObject({ instance_id: 'app-1', status: 'ok', reset_status: 200, app_status: 200 });
  });

  it('Check falls back to GET on 405 and fails on a broken reset', async () => {
    answers[`POST ${A1.reset_url}`] = 405;
    expect((await t.ctl.appInstances.check(P, 'app-1')).status).toBe('ok');
    expect(calls).toEqual([`POST ${A1.reset_url}`, `GET ${A1.reset_url}`, `GET ${A1.url}`]);
    answers[`POST ${A2.reset_url}`] = 500;
    expect(await t.ctl.appInstances.check(P, 'app-2')).toMatchObject({
      status: 'fail',
      reset_status: 500,
      detail: expect.stringMatching(/500/),
    });
  });

  it('Check warns when control does not reach the app (agents may)', async () => {
    answers[`POST ${A1.reset_url}`] = Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    expect(await t.ctl.appInstances.check(P, 'app-1')).toMatchObject({ status: 'warn', detail: expect.stringMatching(/ENOTFOUND/) });
  });

  it('Check refuses an instance in use: the reset would pull the app from under the agent', async () => {
    holdingJob(A1);
    await expect(t.ctl.appInstances.check(P, 'app-1')).rejects.toMatchObject({ code: 'conflict' });
    expect(calls).toEqual([]);
    const res = await t.call('POST', `/api/v1/projects/${P}/app-instances/app-1/check`);
    expect(res.status).toBe(409);
  });
});

describe('allocation: one app instance per job', () => {
  let t: ReturnType<typeof testControl>;
  const P = fixtures().project.id;
  let n = 0;

  beforeEach(() => {
    t = testControl({});
    setInstances([A1, A2, V]);
  });
  afterEach(() => t.close());

  function setInstances(instances: AppInstance[], extra: Partial<ProjectConfig['target']> = {}) {
    const p = t.ctl.store.project(P);
    t.ctl.store.putProject({ ...p, target: { ...p.target, app_mode: 'next_to_rover', instances, ...extra } } as ProjectConfig);
  }

  function job(kind: Job['kind'], status: Job['status'] = 'queued', app_instance: Job['app_instance'] = null): Job {
    const persona = t.ctl.store.project(P).personas[0]!;
    const j: Job = {
      id: `job_alloc${String(n++).padStart(6, '0')}`,
      project_id: P,
      run_id: null,
      kind,
      persona_id: persona.id,
      mode: null,
      finding_id: null,
      agent_id: null,
      status,
      created_at: '2026-11-25T00:00:00.000Z',
      started_at: null,
      ended_at: null,
      outcome_summary: null,
      app_instance,
    };
    t.ctl.store.putJob(j);
    return j;
  }
  const take = (j: Job, status: Job['status'] = 'running') => {
    const inst = t.ctl.appInstances.pick(j);
    if (!inst) throw new Error(`no instance for ${j.id}`);
    t.ctl.store.putJob({ ...j, status, app_instance: inst });
    return inst;
  };

  it('hands each job its own instance; a job waits while none is free', () => {
    expect(take(job('discovery')).id).toBe('app-1');
    expect(take(job('discovery')).id).toBe('app-2');
    // Discovery never takes the verification-only instance: the third discovery job waits.
    expect(t.ctl.appInstances.pick(job('discovery'))).toBe(false);
  });

  it('verification jobs prefer their own instance and never take one a discovery job holds', () => {
    take(job('discovery'));
    expect(take(job('repro')).id).toBe('verify');
    // verify is held; app-2 (serves all) is free and is the only one left for the next repro job.
    expect(take(job('repro')).id).toBe('app-2');
    expect(t.ctl.appInstances.pick(job('repro'))).toBe(false);
  });

  it('frees the instance when the job ends: completed, failed, cancelled or back to the queue', () => {
    setInstances([{ ...A1, serves: 'all' }]);
    for (const end of ['completed', 'failed', 'cancelled', 'queued'] as const) {
      const j = job('discovery');
      const inst = take(j);
      expect(t.ctl.appInstances.pick(job('discovery'))).toBe(false);
      t.ctl.store.putJob({ ...t.ctl.store.job(j.id), status: end, app_instance: end === 'queued' ? null : inst });
      expect(t.ctl.appInstances.pick(job('discovery'))).toEqual({ id: 'app-1', url: A1.url });
    }
  });

  it('a single app URL means one job at a time (the implicit default instance)', () => {
    const p = t.ctl.store.project(P);
    t.ctl.store.putProject({ ...p, target: { ...p.target, app_mode: 'at_url', instances: [] } } as ProjectConfig);
    const first = take(job('discovery'));
    expect(first.id).toBe('default');
    expect(t.ctl.appInstances.pick(job('discovery'))).toBe(false);
    expect(t.ctl.appInstances.pick(job('repro'))).toBe(false);
  });

  it('two projects on one app URL still share one lease', () => {
    take(job('discovery'));
    const other = { ...t.ctl.store.project(P), id: 'prj_other' } as ProjectConfig;
    t.ctl.store.putProject({ ...other, target: { ...other.target, app_mode: 'at_url', instances: [{ ...A1, id: 'x' }] } } as ProjectConfig);
    const j = { ...job('discovery'), project_id: 'prj_other' };
    expect(t.ctl.appInstances.pick(j)).toBe(false);
  });

  it('App inside the agent needs no instance; jobs without a browser need none either', () => {
    setInstances([A1], { app_mode: 'inside_agent' });
    expect(t.ctl.appInstances.pick(job('discovery'))).toBeNull();
    expect(t.ctl.appInstances.assignmentApp(job('discovery', 'assigned'))).toMatchObject({ instance_id: null, url: null });
  });

  it('JobAssignment.app carries the instance URL and its own reset', () => {
    const j = job('discovery');
    const inst = take(j, 'assigned');
    expect(t.ctl.appInstances.assignmentApp(t.ctl.store.job(j.id))).toEqual({
      instance_id: inst.id,
      url: A1.url,
      reset: { url: A1.reset_url, command: null },
    });
    // The instance's URL changed under the job: never reset a different app.
    setInstances([{ ...A1, url: 'http://elsewhere:8080' }, A2, V]);
    expect(t.ctl.appInstances.assignmentApp(t.ctl.store.job(j.id))?.reset).toEqual({ url: null, command: null });
  });

  it('fails the job of a lost agent, which frees its instance', () => {
    const lost: { id: string; detail: string }[] = [];
    // Control started half an hour ago, so its own start doesn't shorten anyone's offline time.
    const clock = new ManualClock('2026-11-25T11:30:00.000Z');
    const ai = new AppInstances({
      db: t.ctl.db,
      store: t.ctl.store,
      clock,
      fetch: async () => new Response(''),
      onLost: (j, detail) => lost.push({ id: j.id, detail }),
    });
    clock.advance(30 * 60_000);
    const agent = (id: string, status: string, hb: string) =>
      t.ctl.db
        .prepare(
          "INSERT INTO agents (id, name, platform, version, status, current_job_id, last_heartbeat_at, created_at) VALUES (?, ?, 'linux-container', '0', ?, NULL, ?, ?)",
        )
        .run(id, id, status, hb, hb);
    agent('agt_lost', 'offline', '2026-11-25T11:40:00.000Z');
    agent('agt_blip', 'offline', '2026-11-25T11:58:00.000Z');
    agent('agt_live', 'busy', '2026-11-25T11:00:00.000Z');
    const a = { ...job('discovery'), agent_id: 'agt_lost' };
    const b = { ...job('discovery'), agent_id: 'agt_blip' };
    const c = { ...job('repro'), agent_id: 'agt_live' };
    t.ctl.store.putJob({ ...a, status: 'running', app_instance: { id: 'app-1', url: A1.url } });
    t.ctl.store.putJob({ ...b, status: 'running', app_instance: { id: 'app-2', url: A2.url } });
    t.ctl.store.putJob({ ...c, status: 'running', app_instance: { id: 'verify', url: V.url } });
    ai.sweep();
    expect(lost).toEqual([{ id: a.id, detail: expect.stringMatching(/agent lost.*app-1 is freed/) }]);
  });
});

describe('lost agents without an app instance', () => {
  it('App inside the agent: the job of an agent offline for more than 10 min fails, and its run ends', () => {
    const clock = new ManualClock('2026-11-25T12:00:00.000Z');
    const t = testControl({ clock });
    try {
      appPerAgent(t.ctl);
      const P = fixtures().project.id;
      const run = t.ctl.runs.startRun(P, {
        fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }],
      } as never);
      const [j] = t.ctl.store.jobsOfRun(run.id);
      t.ctl.db
        .prepare(
          "INSERT INTO agents (id, name, platform, version, status, current_job_id, last_heartbeat_at, created_at) VALUES ('agt_gone', 'gone', 'linux-container', '0', 'offline', ?, ?, ?)",
        )
        .run(j!.id, clock.now().toISOString(), clock.now().toISOString());
      t.ctl.store.putJob({ ...j!, agent_id: 'agt_gone', status: 'running', started_at: clock.now().toISOString(), app_instance: null });
      t.ctl.store.putRun({ ...t.ctl.store.run(run.id), status: 'running' });

      clock.advance(LOST_AGENT_MS - 1);
      t.ctl.runs.tick();
      expect(t.ctl.store.job(j!.id).status).toBe('running');

      clock.advance(2);
      t.ctl.runs.tick();
      const failed = t.ctl.store.job(j!.id);
      expect(failed.status).toBe('failed');
      expect(failed.outcome_summary).toMatch(/^agent lost: offline for more than 10 min/);
      expect(failed.outcome_summary).not.toMatch(/instance/);
      expect(t.ctl.store.run(run.id).status).not.toBe('running');
    } finally {
      t.close();
    }
  });
});
