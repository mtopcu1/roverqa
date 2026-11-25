// App instances (docs/app-modes.md#one-app-per-agent): listing, the dashboard's Check, and the shared helpers.
import { type AppInstance, appInstanceKey, appInstanceProblems, appInstances, type Job, type ProjectConfig } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testControl } from './helpers/control.js';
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
