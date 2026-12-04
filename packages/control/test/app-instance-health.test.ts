// App health in control (health/instances.ts). Classes covered, each named in its test:
// - an instance that fails the start check: the job starts again on a fresh instance, and nothing it sent becomes a lead;
// - the agent's check is the trigger: a job that ends blocked with a typed app error but no failed check ends as said;
// - fresh instances that fail too: the job is started once more, then the run ends blocked with the check that failed;
// - the same start screen the project does not know, twice in a row: accepted, the instance is healthy;
// - health is kept in the database: it is there after a restart, and the Health row lists the unhealthy instances;
// - the hosts feed it, and control never probes the app itself.
import { type AppHealth, type AppInstance, type InfraError, known, type ProjectConfig, type Report, StreamRecord } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { appHealthKey } from '../src/engine/facts.js';
import { appEntries } from '../src/health/app-health.js';
import { checkApp } from '../src/health/checks-target.js';
import { AGENT_CHECK_FAILED, FRESH_INSTANCES_TO_BLOCK, InstanceHealth } from '../src/health/instances.js';
import type { DurableControlType } from '../src/runs/runs.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { frame, inputId, streamOf } from './helpers/records.js';

const P = 'prj_taskboard';
const AT = '2026-12-01T10:00:00.000Z';
const instance = (n: number): AppInstance => ({
  id: `app-${n}`,
  url: `http://app-${n}:8080`,
  reset_url: `http://app-${n}:8080/__reset`,
  reset_command: null,
  serves: 'all',
});

let t: ReturnType<typeof testControl>;
afterEach(() => t?.close());

function setup(opts: { instances?: number; jobs?: number; checker?: 'builtin' | 'engine' } = {}) {
  const clock = new ManualClock(AT);
  const fetched: string[] = [];
  t = testControl({
    clock,
    fetch: (url: string) => {
      fetched.push(String(url));
      return Promise.reject(new TypeError('fetch failed'));
    },
  });
  const ctl = t.ctl;
  const p = ctl.store.project(P);
  const instances = Array.from({ length: opts.instances ?? 3 }, (_, i) => instance(i + 1));
  ctl.store.putProject({
    ...p,
    reserve_verification_slots: 0,
    target: { ...p.target, app_mode: 'next_to_rover', instances },
  } as ProjectConfig);
  const stops: string[] = [];
  ctl.runs.link = {
    isConnected: () => true,
    sendDurable: (_a: string, type: DurableControlType, payload: unknown) => {
      if (type === 'job.stop') stops.push((payload as { job_id: string }).job_id);
    },
  };
  ctl.db
    .prepare(
      "INSERT INTO agents (id, name, platform, version, status, last_heartbeat_at, created_at) VALUES ('agt_a', 'a', 'linux-container', '0.1.0', 'online', ?, ?)",
    )
    .run(AT, AT);
  const run = ctl.runs.startRun(P, {
    fleet: [{ persona_id: 'per_explorer', count: opts.jobs ?? 1, mode: { kind: 'discovery', end: { kind: 'manual' } } }],
  } as never);
  if (opts.checker === 'engine') ctl.db.exec('DROP TRIGGER runs_checker_fixed');
  if (opts.checker === 'engine') ctl.db.prepare("UPDATE runs SET checker = 'engine' WHERE id = ?").run(run.id);
  const job = () => {
    const [j] = ctl.store.jobsOfRun(run.id);
    if (!j) throw new Error('the run has no job');
    return j;
  };
  return { ctl, clock, run, job, stops, fetched, checker: opts.checker ?? 'builtin' };
}
type Ctx = ReturnType<typeof setup>;

const refusal = (said: string): InfraError => ({
  service: 'app',
  kind: 'network',
  http_status: null,
  provider_message: said,
  endpoint: null,
  retry_at: null,
  at: AT,
});

/** The agent's own check of the job's instance, as the `app.health` frame brings it: stored by the hub, then handed to instance health. */
function agentCheck(c: Ctx, check: AppHealth['check'], value: 'healthy' | 'unhealthy') {
  const job = c.job();
  const key = appHealthKey(job);
  const health: AppHealth = {
    app_instance: key as AppHealth['app_instance'],
    check,
    result: known(value, 1, 'blank_frame'),
    at: c.clock.now().toISOString(),
    reporter: 'agent',
  };
  c.ctl.store.appHealth.put(health, c.clock.now().toISOString());
  c.ctl.appInstances.health.agentCheck(job, health);
}
const BLANK = AGENT_CHECK_FAILED.start_screen;

/** A stream of the job as it runs now: two inputs from `first`, and a report whose check said yes. */
function session(c: Ctx, first = 0) {
  const s = streamOf();
  const job = c.job();
  const put = (record: StreamRecord) =>
    c.ctl.store.records.append({ project_id: P, run_id: c.run.id, job_id: job.id, checker: c.checker }, record, AT);
  const inputs = [
    s.input(0, { frames: { before: frame(first), after: frame(first + 1) } }),
    s.input(1, { frames: { before: frame(first + 1), after: frame(first + 2) } }),
  ];
  for (const i of inputs) put(i);
  const base = s.report(inputId(inputs[1]!));
  if (base.type !== 'report') throw new Error('not a report');
  const report: Report = {
    ...base.report,
    measurements: [
      {
        id: `mes_${first.toString().padStart(6, '0')}`,
        instrument: 'vision_question',
        question: 'is the label cut off?',
        frames: [frame(first + 2)],
        answer: { known: true, value: 'yes', confidence: 0.9, source: 'vision_question' },
      },
    ] as Report['measurements'],
  };
  put(StreamRecord.parse({ type: 'report', report }));
  return s.stream;
}

/** The agent ends the job blocked: its start check failed. Its status carries the typed app error, as the real agent's does. */
function blankStart(c: Ctx) {
  agentCheck(c, 'start_screen', 'unhealthy');
  const job = c.job();
  c.ctl.runs.onJobStatus(job.agent_id ?? '', job.id, 'blocked', 'the app shows a blank page', refusal('the app shows a blank page'));
}

describe('an app instance that fails the start check', () => {
  it('class: a job whose app instance fails the start check is restarted on a fresh instance and nothing it sent reaches the inbox', async () => {
    const c = setup();
    c.ctl.runs.tick();
    expect(c.job()).toMatchObject({ status: 'assigned', app_instance: { id: 'app-1' } });
    session(c);
    blankStart(c);
    // Back in the queue, and started again on an instance no check failed on.
    expect(c.job()).toMatchObject({ status: 'assigned', app_instance: { id: 'app-2' } });
    expect(c.job().outcome).toBeUndefined();
    expect(c.job().outcome_summary).toBe(`app instance app-1 failed its start screen check (${BLANK}); starting again on a fresh instance`);
    expect(c.ctl.store.run(c.run.id).ended_at).toBeNull();
    await c.ctl.sentLeads.sync();
    expect(c.ctl.store.leads.list(P)).toEqual([]);
    // What it sends from the fresh instance counts.
    session(c, 10);
    await c.ctl.sentLeads.sync();
    expect(c.ctl.store.leads.list(P)).toHaveLength(1);
  });

  it('class: a lead that reached the inbox before the check failed is closed, with the reason', async () => {
    const c = setup();
    c.ctl.runs.tick();
    session(c);
    await c.ctl.sentLeads.sync();
    expect(c.ctl.store.leads.list(P)).toHaveLength(1);
    blankStart(c);
    expect(c.ctl.store.leads.list(P)).toMatchObject([{ status: 'closed', status_reason: 'app_unhealthy' }]);
    // A closed lead keeps its reason: nobody dismisses it.
    const lead_ids = [c.ctl.store.leads.list(P)[0]!.lead_id];
    const r = await t!.call('POST', `/api/v1/projects/${P}/leads/actions`, { action: 'dismiss', lead_ids });
    expect(r.status).toBe(409);
    expect(c.ctl.store.leads.list(P)).toMatchObject([{ status: 'closed', status_reason: 'app_unhealthy' }]);
  });

  it('class: two fresh instances that fail too end the run blocked, with a message that names the check', () => {
    const c = setup();
    c.ctl.runs.tick();
    for (let i = 0; i < FRESH_INSTANCES_TO_BLOCK; i++) {
      blankStart(c);
      expect(c.job().status).toBe('assigned');
    }
    blankStart(c);
    const summary = `the app failed its start screen check on 2 fresh instances in a row: ${BLANK}`;
    expect(c.job()).toMatchObject({
      status: 'blocked',
      outcome_summary: summary,
      outcome: { type: 'blocked', reason: { reason: 'app_unhealthy' } },
    });
    expect(c.ctl.runs.end(c.run.id)).toMatchObject({ type: 'blocked', reason: { reason: 'app_unhealthy', detail: summary } });
    expect(c.ctl.store.run(c.run.id)).toMatchObject({ status: 'failed', end_reason: 'infra_error' });
    expect(c.ctl.appInstances.health.failuresOf(c.job().id).map((f) => [f.n, f.check, f.app_instance])).toEqual([
      [1, 'start_screen', `instance:${P}:app-1`],
      [2, 'start_screen', `instance:${P}:app-2`],
      [3, 'start_screen', `instance:${P}:app-3`],
    ]);
  });

  it('class: once a job of a run ended blocked for the app, its other jobs are not started again', () => {
    const c = setup({ jobs: 2, instances: 1 });
    c.ctl.runs.tick();
    for (let i = 0; i <= FRESH_INSTANCES_TO_BLOCK; i++) blankStart(c);
    const [first, second] = c.ctl.store.jobsOfRun(c.run.id);
    expect(first!.status).toBe('blocked');
    expect(second!.status).toBe('assigned');
    c.ctl.appInstances.health.agentCheck(second!, {
      app_instance: appHealthKey(second!) as AppHealth['app_instance'],
      check: 'reachable',
      result: known('unhealthy', 1, 'reach'),
      at: AT,
      reporter: 'agent',
    });
    c.ctl.runs.onJobStatus('agt_a', second!.id, 'blocked', 'the app did not answer', refusal('the app did not answer'));
    expect(c.ctl.store.job(second!.id).status).toBe('blocked');
  });

  it('class: a typed app error on the status alone, with no check that failed, is no failure of the instance: the job ends blocked as said', () => {
    const c = setup();
    c.ctl.runs.tick();
    const job = c.job();
    c.ctl.runs.onJobStatus('agt_a', job.id, 'blocked', 'the app did not answer', refusal('the app did not answer'));
    expect(c.job()).toMatchObject({ status: 'blocked', outcome_summary: 'the app did not answer', app_instance: { id: 'app-1' } });
    expect(c.ctl.appInstances.health.failuresOf(job.id)).toEqual([]);
    expect(c.ctl.appInstances.health.unhealthy(P, 'app-1')).toBe(false);
  });

  it('class: an unhealthy check with no typed error on the status still sends the job to a fresh instance; a healthy or unknown check never does', () => {
    const c = setup();
    c.ctl.runs.tick();
    agentCheck(c, 'reachable', 'healthy');
    expect(c.ctl.appInstances.health.failuresOf(c.job().id)).toEqual([]);
    const key = appHealthKey(c.job());
    c.ctl.appInstances.health.agentCheck(c.job(), {
      app_instance: key as AppHealth['app_instance'],
      check: 'start_screen',
      result: { known: false, reason: 'not_read' },
      at: AT,
      reporter: 'agent',
    });
    expect(c.ctl.appInstances.health.failuresOf(c.job().id)).toEqual([]);
    agentCheck(c, 'start_screen', 'unhealthy');
    // The same instance failing twice before the job ends is one failure.
    agentCheck(c, 'start_screen', 'unhealthy');
    expect(c.ctl.appInstances.health.failuresOf(c.job().id)).toHaveLength(1);
    c.ctl.runs.onJobStatus('agt_a', c.job().id, 'blocked', 'the start screen was blank');
    expect(c.job()).toMatchObject({ status: 'assigned', app_instance: { id: 'app-2' } });
    expect(c.job().outcome_summary).toBe(`app instance app-1 failed its start screen check (${BLANK}); starting again on a fresh instance`);
  });

  it('class: a job that ends blocked for another reason, or for the app while its run is being stopped, ends as said', () => {
    const c = setup();
    c.ctl.runs.tick();
    c.ctl.runs.stopRun(c.run.id, 'stopped by a person');
    blankStart(c);
    expect(c.job().status).toBe('blocked');
    const d = setup();
    d.ctl.runs.tick();
    d.ctl.runs.onJobStatus('agt_a', d.job().id, 'blocked', 'the service answered 503', {
      ...refusal('503'),
      service: 'vision',
      kind: 'server',
    });
    expect(d.job().status).toBe('blocked');
    expect(d.ctl.appInstances.health.failuresOf(d.job().id)).toEqual([]);
  });
});

describe("the engine's answer about the start screen", () => {
  const unrecognised = known('unrecognised' as const, 0.8, 'ingest');

  it('class: a start screen the project does not know stops the job, which starts again on a fresh instance', () => {
    const c = setup({ checker: 'engine' });
    c.ctl.runs.tick();
    c.ctl.runs.onJobStatus('agt_a', c.job().id, 'running', null);
    const stream = session(c);
    c.ctl.store.records.setStartScreen(stream, unrecognised);
    c.ctl.runs.tick();
    expect(c.stops).toEqual([c.job().id]);
    expect(c.job().status).toBe('stopping');
    expect(c.ctl.appInstances.health.failed(`instance:${P}:app-1`)).toMatchObject([{ check: 'start_screen', reporter: 'agent' }]);
    c.ctl.runs.onJobStatus('agt_a', c.job().id, 'cancelled', 'stopped');
    expect(c.job()).toMatchObject({ status: 'assigned', app_instance: { id: 'app-2' } });
    expect(c.ctl.appInstances.health.discarded(stream)).toBe(true);
  });

  it('class: the same start screen twice in a row is accepted: the second instance is healthy and the job goes on', () => {
    const c = setup({ checker: 'engine' });
    c.ctl.runs.tick();
    c.ctl.store.records.setStartScreen(session(c, 40), unrecognised);
    c.ctl.runs.tick();
    c.ctl.runs.onJobStatus('agt_a', c.job().id, 'cancelled', 'stopped');
    expect(c.job()).toMatchObject({ status: 'assigned', app_instance: { id: 'app-2' } });
    const second = session(c, 40);
    c.ctl.store.records.setStartScreen(second, unrecognised);
    c.ctl.runs.tick();
    expect(c.stops).toHaveLength(1);
    expect(c.job()).toMatchObject({ status: 'assigned', app_instance: { id: 'app-2' } });
    expect(c.ctl.appInstances.health.unhealthy(P, 'app-2')).toBe(false);
    expect(c.ctl.store.appHealth.of(`instance:${P}:app-2`)).toMatchObject([{ check: 'start_screen', result: { value: 'healthy' } }]);
    expect(c.ctl.appInstances.health.discarded(second)).toBe(false);
  });

  it('class: a different unknown start screen on the fresh instance is a second failure, not an accepted screen', () => {
    const c = setup({ checker: 'engine' });
    c.ctl.runs.tick();
    c.ctl.store.records.setStartScreen(session(c, 40), unrecognised);
    c.ctl.runs.tick();
    c.ctl.runs.onJobStatus('agt_a', c.job().id, 'cancelled', 'stopped');
    c.ctl.store.records.setStartScreen(session(c, 70), unrecognised);
    c.ctl.runs.tick();
    expect(c.stops).toHaveLength(2);
    expect(c.ctl.appInstances.health.failuresOf(c.job().id).map((f) => f.accepted)).toEqual([false, false]);
  });

  it('class: an answer that is recognised, or unknown, changes nothing', () => {
    const c = setup({ checker: 'engine' });
    c.ctl.runs.tick();
    c.ctl.store.records.setStartScreen(session(c), known('recognised' as const, 0.9, 'ingest'));
    c.ctl.store.records.setStartScreen(session(c, 20), { known: false, reason: 'no_prior' });
    c.ctl.runs.tick();
    expect(c.stops).toEqual([]);
    expect(c.ctl.appInstances.health.failuresOf(c.job().id)).toEqual([]);
  });
});

describe('health per app instance', () => {
  it('class: health survives a restart of control, and a job gets a healthy instance before an unhealthy one', () => {
    const c = setup();
    c.ctl.runs.tick();
    blankStart(c);
    // A second module on the same database is control after a restart: nothing was kept in memory.
    const again = new InstanceHealth({ db: c.ctl.db, store: c.ctl.store, clock: c.clock });
    expect(again.unhealthy(P, 'app-1')).toBe(true);
    expect(again.unhealthy(P, 'app-2')).toBe(false);
    expect(again.list()).toMatchObject([
      { project_id: P, instance_id: 'app-1', check: { check: 'start_screen', reporter: 'agent' }, detail: BLANK },
    ]);
    expect(again.failuresOf(c.job().id)).toHaveLength(1);
  });

  it('class: the Health row of the app lists its unhealthy instance with the check that failed, and control does not probe', () => {
    const c = setup({ instances: 1 });
    c.ctl.runs.tick();
    const [app] = appEntries(c.ctl.store.projects());
    const facts = () => ({ app: app!, fresh: [], last: null, agent: null, watchers: 0, unhealthy: c.ctl.appInstances.health.list() });
    expect(checkApp(c.ctl.healthDeps, facts())).toMatchObject({ status: 'unknown', detail: 'no host checks apps yet', source: null });
    blankStart(c);
    const row = checkApp(c.ctl.healthDeps, facts());
    expect(row.status).toBe('fail');
    expect(row.detail).toBe('instance app-1 failed its start screen check');
    expect(row.source).toEqual({ by: 'agent', name: null, at: AT });
    // The same, as fields the Health page lists: the instance, the check, who said so and when.
    expect(row.unhealthy).toEqual([
      { project_id: P, instance_id: 'app-1', check: 'start_screen', detail: BLANK, reporter: 'agent', at: AT },
    ]);
    expect(c.fetched).toEqual([]);
  });

  it('class: what the hosts say about reaching an app is kept for each instance with that URL', () => {
    const c = setup();
    const report = (status: 'ok' | 'error', at: string) =>
      c.ctl.appHealth.hostReport('hst_1', 'gpu-box', null, [
        {
          key: 'net:http://app-2:8080',
          url: 'http://app-2:8080',
          status,
          http_status: status === 'ok' ? 200 : null,
          reason: status === 'ok' ? null : 'ECONNREFUSED',
          latency_ms: null,
          checked_at: at,
          via: 'supervisor',
          trigger: 'interval',
        },
      ]);
    report('error', AT);
    expect(c.ctl.appInstances.health.list()).toMatchObject([{ instance_id: 'app-2', check: { check: 'reachable', reporter: 'host' } }]);
    // The job is not sent to the instance no host reaches while another is free.
    c.ctl.store.putProject({
      ...c.ctl.store.project(P),
      target: { ...c.ctl.store.project(P).target, instances: [instance(2), instance(3)] },
    } as ProjectConfig);
    expect(c.ctl.appInstances.pick({ ...c.job(), status: 'queued' })).toEqual({ id: 'app-3', url: 'http://app-3:8080' });
    report('ok', '2026-12-01T10:01:00.000Z');
    expect(c.ctl.appInstances.health.list()).toEqual([]);
  });
});
