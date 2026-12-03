// The checker seam (I15, I19): a run has one checker, chosen when it starts and written on it; every question about
// the run goes to that checker and to no other, whatever happens to it later.
import { infraUnknown, JobId, type Known, type Run, type RunChecker } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { Checkers } from '../src/checker/checkers.js';
import { CHOICE_FRESH_MS, CheckerChoice, chooseChecker } from '../src/checker/choice.js';
import { EngineChecker } from '../src/checker/engine.js';
import { EngineHttp } from '../src/checker/engine-http.js';
import { type CheckerHost, registerCheckerModules } from '../src/checker/host.js';
import type { CheckerAdapter } from '../src/checker/seam.js';
import { ManualClock } from '../src/util/clock.js';
import { checkerContract } from './helpers/checker-contract.js';
import { testControl } from './helpers/control.js';
import { FakeRecordEngine, recordEngineConfig } from './helpers/fake-record-engine.js';
import { lead, plan, target, verdict } from './helpers/records.js';

const PROJECT = 'prj_taskboard';
const JOB = JobId.parse('job_seam0001');
const FLEET = { fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }] };

let t: ReturnType<typeof testControl> | null = null;
afterEach(() => {
  t?.close();
  t = null;
});

function setup(engine: FakeRecordEngine | null) {
  const clock = new ManualClock('2026-12-01T10:00:00.000Z');
  t = testControl({
    clock,
    ...(engine ? { config: recordEngineConfig(engine), env: { ROVERQA_TEST_ENGINE_TOKEN: engine.token } } : {}),
    fetch: (url, init) => (engine ? engine.fetch(String(url), init ?? {}) : Promise.reject(new TypeError('fetch failed'))),
  });
  return { ...t, clock };
}

async function startRun(c: Pick<ReturnType<typeof testControl>, 'call'>): Promise<Run> {
  const res = await c.call('POST', `/api/v1/projects/${PROJECT}/runs`, FLEET);
  expect(res.status).toBe(201);
  return res.body;
}

/**
 * A built-in checker that counts every question it is asked and answers each with a known value. Given a control,
 * it takes the place of the answers of the built-in checker that control has behind its seam.
 */
function countingBuiltin(ctl?: ReturnType<typeof testControl>['ctl']) {
  let calls = 0;
  const said = <T>(value: T) => {
    calls++;
    return Promise.resolve<Known<T>>({ known: true, value, confidence: 1, source: 'builtin' });
  };
  const adapter: CheckerAdapter = {
    kind: 'builtin',
    map: { snapshot: () => said({ screens: [], edges: [], start: { known: false, reason: 'no_prior' } }) },
    targets: { targets: () => said([target()]) },
    leads: {
      page: () => said({ items: [lead()] }),
      verify: () => said(plan()),
      verdict: () => said(verdict('reproduced', ['violated', 'violated'])),
    },
  };
  if (ctl) {
    const real = ctl.checkers.of('builtin');
    Object.assign(real.map, adapter.map);
    Object.assign(real.targets, adapter.targets);
    Object.assign(real.leads, adapter.leads);
  }
  return { adapter, calls: () => calls };
}

/** Every question the seam has, asked of the checker of a run. */
async function askEverything(c: ReturnType<Checkers['forRun']>, jobId: string) {
  const job_id = JobId.parse(jobId);
  return [
    await c.targets.targets({ project_id: PROJECT, job_id, limit: 5 }),
    await c.map.snapshot(PROJECT),
    await c.leads.page(PROJECT, null, 100),
    await c.leads.verify(PROJECT, 'lead:1'),
    await c.leads.verdict(PROJECT, 'plan:1'),
  ];
}

describe('one checker per run', () => {
  it('an engine that becomes unreachable in the middle of a run never causes a call to the built-in checker', async () => {
    const engine = new FakeRecordEngine();
    engine.plans.set('lead:1', plan());
    engine.targets.set(PROJECT, { known: true, value: [target()], confidence: 1, source: 'map' });
    const c = setup(engine);
    const builtin = countingBuiltin(c.ctl);

    const run = await startRun(c);
    expect(run.checker).toBe('engine');
    const job = c.ctl.store.jobsOfRun(run.id)[0];
    if (!job) throw new Error('the run has no job');
    // While the engine answers, the run's questions are answered by it.
    const before = await askEverything(c.ctl.checkers.forRun(run.id), job.id);
    expect(before.map((a) => a.known)).toEqual([true, true, true, true, false]);

    engine.down = true;
    for (const of of [c.ctl.checkers.forRun(run.id), c.ctl.checkers.forJob(job.id)]) {
      expect(of.checker).toMatchObject({ known: true, value: 'engine' });
      for (const answer of await askEverything(of, job.id)) {
        // Unknown, because the engine did not answer: not an empty list, and not the other checker's answer.
        expect(answer).toMatchObject({ known: false, reason: 'infra', infra: { service: 'engine' } });
      }
    }
    expect(builtin.calls()).toBe(0);
    expect(c.ctl.store.run(run.id).checker).toBe('engine');
    expect(c.ctl.checkerHost.engineWaiting()).toMatchObject({ known: false, reason: 'infra' });

    // A run that starts while the engine is away gets the built-in checker. The first run keeps its own.
    const second = await startRun(c);
    expect(second.checker).toBe('builtin');
    expect(c.ctl.store.run(run.id).checker).toBe('engine');
    const asked = builtin.calls();
    await askEverything(c.ctl.checkers.forRun(second.id), job.id);
    expect(builtin.calls()).toBe(asked + 5);
    await askEverything(c.ctl.checkers.forRun(run.id), job.id);
    expect(builtin.calls()).toBe(asked + 5);

    // The engine is back: the first run is answered by it again, and the second run stays with the built-in checker.
    engine.down = false;
    c.clock.advance(60_000);
    const after = await c.ctl.checkers.forRun(run.id).targets.targets({ project_id: PROJECT, job_id: JobId.parse(job.id), limit: 5 });
    expect(after).toMatchObject({ known: true, source: 'map' });
    expect(c.ctl.checkerHost.engineWaiting()).toBeNull();
    expect(c.ctl.store.run(second.id).checker).toBe('builtin');
  });

  it('a built-in run is never asked of the engine, even after the engine learns the records contract', async () => {
    const engine = new FakeRecordEngine();
    engine.v1.versions = [1];
    const c = setup(engine);
    const builtin = countingBuiltin(c.ctl);
    const run = await startRun(c);
    expect(run.checker).toBe('builtin');
    // The engine learns the records contract later: the run that started without it stays where it started.
    engine.v1.versions = [1, 2];
    c.clock.advance(10 * 60_000);
    await c.ctl.engine.hello();
    await askEverything(c.ctl.checkers.forRun(run.id), 'job_seam0001');
    expect(builtin.calls()).toBe(5);
    expect(engine.calls).toEqual([]);
  });

  it('the checker is chosen when the run starts: engine only when it answered a hello on the records contract', async () => {
    expect(chooseChecker({ enabled: false, agreed: { contract_version: 2 } })).toBe('builtin');
    expect(chooseChecker({ enabled: true, agreed: null })).toBe('builtin');
    expect(chooseChecker({ enabled: true, agreed: { contract_version: 1 } })).toBe('builtin');
    expect(chooseChecker({ enabled: true, agreed: { contract_version: 2 } })).toBe('engine');

    const off = setup(null);
    expect((await startRun(off)).checker).toBe('builtin');
    off.close();
    // An engine that speaks only the older contract checks no run.
    const old = new FakeRecordEngine();
    old.v1.versions = [1];
    expect((await startRun(setup(old))).checker).toBe('builtin');
  });

  it('a run is chosen on what the engine said when asked, also when the agreement runs out before the run is written', async () => {
    let now = 0;
    const engine = {
      enabled: true,
      agreed: null as { contract_version: number } | null,
      check: () => {
        engine.agreed = { contract_version: 2 };
        return Promise.resolve();
      },
    };
    const choice = new CheckerChoice(engine, () => now);
    expect(choice.choose()).toBe('builtin');
    await choice.refresh();
    // The agreement the client holds runs out while the other checks of the preflight run.
    engine.agreed = null;
    now += 2_000;
    expect(choice.choose()).toBe('engine');
    // Without a fresh ask the choice reads the client again.
    now += CHOICE_FRESH_MS;
    expect(choice.choose()).toBe('builtin');
    // An engine that does not answer the ask: built-in, also when it answered a moment ago.
    engine.check = () => Promise.resolve();
    await choice.refresh();
    expect(choice.choose()).toBe('builtin');
    // An engine switched off is never chosen on an earlier answer.
    engine.agreed = { contract_version: 2 };
    await choice.refresh();
    engine.enabled = false;
    expect(choice.choose()).toBe('builtin');
  });

  it('the run page data includes the checker', async () => {
    const c = setup(new FakeRecordEngine());
    const run = await startRun(c);
    const page = await c.call('GET', `/api/v1/runs/${run.id}`);
    expect(page.status).toBe(200);
    expect(page.body.run.checker).toBe('engine');
    const list = await c.call('GET', `/api/v1/projects/${PROJECT}/runs`);
    expect(list.body.items.find((r: Run) => r.id === run.id).checker).toBe('engine');
  });

  it('a kind with no checker behind the seam answers unknown, and the other checker is not asked in its place', async () => {
    const engine = new FakeRecordEngine();
    engine.v1.versions = [1];
    const c = setup(engine);
    const run = await startRun(c);
    expect(run.checker).toBe('builtin');
    // Control has both checkers behind its seam. A seam with the engine adapter alone has nobody to ask for this run.
    expect(c.ctl.checkers.has('builtin')).toBe(true);
    const checkers = new Checkers({
      refresh: () => Promise.resolve(),
      store: c.ctl.store,
      choose: () => 'builtin',
    });
    checkers.register(new EngineChecker(c.ctl.checkerHost.engineCalls));
    expect(checkers.has('builtin')).toBe(false);
    for (const answer of await askEverything(checkers.forRun(run.id), 'job_seam0001'))
      expect(answer).toMatchObject({ known: false, reason: 'not_applicable' });
    expect(engine.calls).toEqual([]);
  });

  it('a run from before runs had a checker is answered unknown, with that as the cause', async () => {
    const builtin = countingBuiltin();
    const old = { id: 'run_old', project_id: PROJECT };
    const checkers = new Checkers({
      refresh: () => Promise.resolve(),
      store: {
        run: () => old as Run,
        job: () => {
          throw new Error('not asked');
        },
        leads: setup(null).ctl.store.leads,
      },
      choose: () => 'builtin',
    });
    checkers.register(builtin.adapter);
    const of = checkers.forRun('run_old');
    expect(of.checker).toMatchObject({ known: false, reason: 'not_tracked' });
    for (const answer of await askEverything(of, 'job_seam0001'))
      expect(answer).toMatchObject({ known: false, reason: 'not_applicable', cause: { reason: 'not_tracked' } });
    expect(builtin.calls()).toBe(0);
  });

  it('the check of a lead uses the checker of the run that produced the lead', async () => {
    const engine = new FakeRecordEngine();
    engine.plans.set('lead:1', plan());
    const c = setup(engine);
    const builtin = countingBuiltin(c.ctl);
    const at = c.clock.now().toISOString();
    c.ctl.store.leads.put(lead(), { project_id: PROJECT, checker: 'engine', run_id: null, job_id: null }, at);
    c.ctl.store.leads.put(
      lead({ id: 'lead:2', key: 'k:other', defect_key: { class: 'no_reaction', anchor: { type: 'screen', value: 'scr:a' } } }),
      { project_id: PROJECT, checker: 'builtin', run_id: null, job_id: null },
      at,
    );
    expect((await c.ctl.checkers.forLead(PROJECT, 'lead:1').leads.verify(PROJECT, 'lead:1')).known).toBe(true);
    expect(builtin.calls()).toBe(0);
    await c.ctl.checkers.forLead(PROJECT, 'lead:2').leads.verify(PROJECT, 'lead:2');
    expect(builtin.calls()).toBe(1);
    expect(engine.calls.filter((p) => p.includes('lead%3A2'))).toEqual([]);
    // A lead control does not hold has no checker to ask.
    expect(await c.ctl.checkers.forLead(PROJECT, 'lead:none').leads.verify(PROJECT, 'lead:none')).toMatchObject({ known: false });
  });

  it('one adapter per kind: a second one is refused', () => {
    const c = setup(null);
    expect(() => c.ctl.checkers.register(new EngineChecker(c.ctl.checkerHost.engineCalls))).toThrow(/registered twice/);
  });
});

describe('the engine adapter', () => {
  it('an answer that does not match the contract is unknown, never passed on', async () => {
    const engine = new FakeRecordEngine();
    const c = setup(engine);
    // A target without an element reference: not a target of the contract.
    engine.targets.set(PROJECT, JSON.parse('{"known":true,"value":[{"id":"t"}],"confidence":1,"source":"map"}'));
    const answer = await c.ctl.checkers.of('engine').targets.targets({ project_id: PROJECT, job_id: JOB, limit: 5 });
    expect(answer).toMatchObject({ known: false, reason: 'infra', infra: { service: 'engine', kind: 'outage' } });
  });

  it('an engine that says it does not hold a lead did answer: the reason is not an outage and nothing waits on it', async () => {
    const engine = new FakeRecordEngine();
    const adapter = new EngineChecker(
      new EngineHttp({
        settings: () => recordEngineConfig(engine).engine,
        resolveToken: () => engine.token,
        fetch: engine.fetch,
        hello: () => Promise.resolve({ contract_version: 2 }),
      }),
    );
    engine.down = true;
    expect(await adapter.leads.verify(PROJECT, 'lead:1')).toMatchObject({ known: false, reason: 'infra' });
    expect(adapter.waiting()).toMatchObject({ reason: 'infra' });
    engine.down = false;
    expect(await adapter.leads.verify(PROJECT, 'lead:gone')).toMatchObject({ known: false, reason: 'not_applicable' });
    expect(adapter.waiting()).toBeNull();
  });

  it('an unknown the engine sends is handed on as sent, and nothing left to try stays an empty list', async () => {
    const engine = new FakeRecordEngine();
    const c = setup(engine);
    const ask = () => c.ctl.checkers.of('engine').targets.targets({ project_id: PROJECT, job_id: JOB, home_area: 'settings', limit: 5 });
    expect(await ask()).toEqual({ known: true, value: [], confidence: 1, source: 'map' });
    const cannotSay = infraUnknown({ service: 'perception', kind: 'budget' }, 'out of budget');
    engine.targets.set(PROJECT, cannotSay);
    expect(await ask()).toEqual(cannotSay);
    expect(engine.targetRequests.at(-1)).toEqual({ project_id: PROJECT, job_id: JOB, home_area: 'settings', limit: 5 });
  });

  it('calls carry the token and the agreed contract version, and a refused token is an auth unknown', async () => {
    const engine = new FakeRecordEngine();
    const seen: Record<string, string>[] = [];
    const http = new EngineHttp({
      settings: () => ({ ...recordEngineConfig(engine).engine, round_timeout_ms: 1000 }),
      resolveToken: () => 'wrong-token',
      fetch: (url, init) => {
        seen.push(Object.fromEntries(new Headers(init.headers)));
        return engine.fetch(url, init);
      },
      hello: () => Promise.resolve({ contract_version: 2 }),
    });
    const adapter = new EngineChecker(http);
    expect(await adapter.map.snapshot(PROJECT)).toMatchObject({ known: false, reason: 'infra', infra: { kind: 'auth' } });
    expect(seen[0]).toMatchObject({ authorization: 'Bearer wrong-token', 'x-roverqa-engine-contract': '2' });
    // An engine that agreed on the older contract has no record routes: nothing is sent.
    const older = new EngineChecker(
      new EngineHttp({
        settings: () => recordEngineConfig(engine).engine,
        resolveToken: () => engine.token,
        fetch: engine.fetch,
        hello: () => Promise.resolve({ contract_version: 1 }),
      }),
    );
    expect(await older.map.snapshot(PROJECT)).toMatchObject({ known: false, reason: 'infra' });
    expect(engine.calls).toEqual(['GET /map']);
  });
});

describe('modules behind the seam', () => {
  it('control calls the register hook of every part that has one, in order, and skips the others', () => {
    const c = setup(null);
    const order: string[] = [];
    const hooked = (name: string) => ({ register: (host: CheckerHost) => void order.push(`${name}:${host.checkers === c.ctl.checkers}`) });
    expect(registerCheckerModules(c.ctl.checkerHost, [hooked('a'), { other: 1 }, hooked('b')])).toBe(2);
    expect(order).toEqual(['a:true', 'b:true']);
  });

  it('a periodic task a module registers runs from start until stop', async () => {
    const c = setup(null);
    let runs = 0;
    c.ctl.checkerHost.every('test.task', 5, () => runs++);
    await new Promise((r) => setTimeout(r, 30));
    expect(runs).toBe(0);
    c.ctl.start({ healthChecks: false });
    await new Promise((r) => setTimeout(r, 40));
    expect(runs).toBeGreaterThan(0);
    c.ctl.stop();
    const stoppedAt = runs;
    await new Promise((r) => setTimeout(r, 30));
    expect(runs).toBe(stoppedAt);
  });
});

checkerContract('engine', () => {
  const engine = new FakeRecordEngine();
  engine.leads.set(PROJECT, [
    lead(),
    lead({
      id: 'lead:2',
      key: 'k:77aa',
      defect_key: { class: 'no_reaction', anchor: { type: 'element', value: 'el:more' } },
      gate: { type: 'held', reason: 'expectation_unknown' },
    }),
  ]);
  engine.plans.set('lead:1', plan());
  engine.verdicts.set('plan:1', {
    known: true,
    value: verdict('reproduced', ['violated', 'unknown', 'violated']),
    confidence: 1,
    source: 'judge',
  });
  engine.targets.set(PROJECT, { known: true, value: [target(), target({ id: 'tgt:2' })], confidence: 1, source: 'map' });
  const http = new EngineHttp({
    settings: () => recordEngineConfig(engine).engine,
    resolveToken: () => engine.token,
    fetch: engine.fetch,
    hello: () => Promise.resolve({ contract_version: 2 }),
  });
  const kind: RunChecker = 'engine';
  const adapter = new EngineChecker(http);
  expect(adapter.kind).toBe(kind);
  return {
    adapter,
    projectId: PROJECT,
    jobId: JOB,
    leadId: 'lead:1',
    judgedPlanId: 'plan:1',
    breakIt: () => {
      engine.down = true;
    },
  };
});
