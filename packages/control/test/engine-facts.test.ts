// Action facts reach the engine through control, in order: the hub stores every `action.fact` frame before it acks
// it (only while an engine is enabled), and the forwarder sends them by stream (session, or a replay's job and
// attempt) and seq, in batches, keeping them through an engine outage and dropping only facts the engine refuses.
import { type ActionFact, ENGINE_MAX_FACTS_PER_BATCH } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { FACT_MAX_AGE_MS, factStream } from '../src/engine/facts.js';
import { ManualClock } from '../src/util/clock.js';
import { FakeAgent } from './fake-agent.js';
import { serverControl, testControl } from './helpers/control.js';
import { FakeEngine, sampleFact } from './helpers/fake-engine.js';

const ENGINE_URL = 'http://engine.test:8700';
const engineConfig = { engine: { enabled: true, url: ENGINE_URL, token_ref: 'env:ROVERQA_ENGINE_TOKEN' } };

let t: ReturnType<typeof testControl> | null = null;
afterEach(() => {
  t?.close();
  t = null;
});

function setup(o: { enabled?: boolean } = {}) {
  const engine = new FakeEngine(ENGINE_URL);
  const clock = new ManualClock('2026-12-01T10:00:00.000Z');
  t = testControl({
    clock,
    config: o.enabled === false ? undefined : engineConfig,
    env: { ROVERQA_ENGINE_TOKEN: engine.token },
    fetch: (url, init) => engine.fetch(url, init ?? {}),
  });
  return { engine, clock, ctl: t.ctl };
}

const fact = (id: string, session: string | null, seq: number, over: Partial<ActionFact> = {}) =>
  sampleFact({
    id,
    session_id: session,
    seq,
    ...(session === null ? { source: 'replay', attempt: 0, plan_id: null } : {}),
    ...over,
  });

describe('engine facts: forwarding', () => {
  it('a stored row that no longer reads as a fact is dropped as refused; the rest is sent', async () => {
    const { ctl, engine } = setup();
    ctl.engineFacts.take(fact('afc_ok00000001', 'ses_aaaa', 1));
    ctl.engineFacts.take(fact('afc_bad0000001', 'ses_aaaa', 2));
    ctl.db.prepare('UPDATE engine_fact_outbox SET fact_json = ? WHERE fact_id = ?').run('{"id":"afc_bad0000001"}', 'afc_bad0000001');
    const r = await ctl.engineFacts.flush();
    expect(r).toMatchObject({ sent: 1, refused: 1, waiting: 0, stopped: null });
    expect([...engine.facts.keys()]).toEqual(['afc_ok00000001']);
  });

  it('nothing is stored while the engine is disabled', () => {
    const { ctl } = setup({ enabled: false });
    ctl.engineFacts.take(fact('afc_off0000001', 'ses_run1a1', 1));
    expect(ctl.engineFacts.waiting()).toBe(0);
  });

  it('sends in order: the stream waiting longest first, seq within it; then nothing waits', async () => {
    const { ctl, engine, clock } = setup();
    ctl.engineFacts.take(fact('afc_b000000002', 'ses_bbbb', 2));
    clock.advance(1);
    ctl.engineFacts.take(fact('afc_a000000001', 'ses_aaaa', 1));
    ctl.engineFacts.take(fact('afc_b000000001', 'ses_bbbb', 1));
    clock.advance(1);
    ctl.engineFacts.take(fact('afc_r000000001', null, 1, { job_id: 'job_run1a' }));
    ctl.engineFacts.take(fact('afc_b000000001', 'ses_bbbb', 1)); // the agent resent it: stored once
    expect(ctl.engineFacts.waiting()).toBe(4);
    const r = await ctl.engineFacts.flush();
    expect(r).toMatchObject({ sent: 4, duplicates: 0, waiting: 0, stopped: null });
    expect(engine.batches).toEqual([['afc_b000000001', 'afc_b000000002', 'afc_a000000001', 'afc_r000000001']]);
  });

  it('batches of at most ENGINE_MAX_FACTS_PER_BATCH', async () => {
    const { ctl, engine } = setup();
    const n = ENGINE_MAX_FACTS_PER_BATCH + 20;
    for (let i = 1; i <= n; i++) ctl.engineFacts.take(fact(`afc_bulk${String(i).padStart(6, '0')}`, 'ses_bulk', i));
    const r = await ctl.engineFacts.flush();
    expect(r.sent).toBe(n);
    expect(engine.batches.map((b) => b.length)).toEqual([ENGINE_MAX_FACTS_PER_BATCH, 20]);
    expect(engine.batches.flat()).toEqual([...engine.facts.keys()]);
  });

  it('keeps facts through an engine outage and sends them once it answers; a resent batch is harmless', async () => {
    const { ctl, engine } = setup();
    ctl.engineFacts.take(fact('afc_keep000001', 'ses_kkkk', 1));
    engine.failOn = /^\/facts/;
    engine.failures = ['network', 'network', 'network'];
    const down = await ctl.engineFacts.flush();
    expect(down.waiting).toBe(1);
    expect(down.stopped).toContain('ECONNREFUSED');
    // The engine took it but the answer was lost: control sends it again, the engine counts a duplicate.
    engine.facts.set('afc_keep000001', fact('afc_keep000001', 'ses_kkkk', 1));
    const up = await ctl.engineFacts.flush();
    expect(up).toMatchObject({ sent: 0, duplicates: 1, waiting: 0 });
  });

  it('a batch the engine refuses is sent fact by fact: only the bad fact is dropped', async () => {
    const { ctl, engine } = setup();
    for (let i = 1; i <= 3; i++) ctl.engineFacts.take(fact(`afc_poison0000${i}`, 'ses_pppp', i));
    engine.refuseFact = (f) => f.id === 'afc_poison00002';
    const r = await ctl.engineFacts.flush();
    expect(r).toMatchObject({ sent: 2, refused: 1, waiting: 0 });
    expect([...engine.facts.keys()]).toEqual(['afc_poison00001', 'afc_poison00003']);
  });

  it('a wrong token stops the flush and keeps every fact', async () => {
    const { ctl, engine } = setup();
    ctl.engineFacts.take(fact('afc_tok0000001', 'ses_tttt', 1));
    engine.token = 'rotated-on-the-engine';
    const r = await ctl.engineFacts.flush();
    expect(r.waiting).toBe(1);
    expect(r.stopped).toContain('unauthorized');
  });

  it('facts older than FACT_MAX_AGE_MS are dropped, not sent', async () => {
    const { ctl, engine, clock } = setup();
    ctl.engineFacts.take(fact('afc_old0000001', 'ses_oooo', 1));
    clock.advance(FACT_MAX_AGE_MS + 1);
    ctl.engineFacts.take(fact('afc_new0000001', 'ses_nnnn', 1));
    const r = await ctl.engineFacts.flush();
    expect(r).toMatchObject({ expired: 1, sent: 1 });
    expect([...engine.facts.keys()]).toEqual(['afc_new0000001']);
  });

  it('an engine without the action_facts capability gets none', async () => {
    const { ctl, engine } = setup();
    engine.capabilities = ['leads'];
    ctl.engineFacts.take(fact('afc_cap0000001', 'ses_cccc', 1));
    const r = await ctl.engineFacts.flush();
    expect(r).toMatchObject({ sent: 0, waiting: 0 });
    expect(engine.paths()).toEqual(['POST /hello']);
  });

  it('factStream: the session, else job and attempt', () => {
    expect(factStream({ session_id: 'ses_x', job_id: 'job_y', attempt: null })).toBe('ses_x');
    expect(factStream({ session_id: null, job_id: 'job_y', attempt: 2 })).toBe('job_y#2');
  });
});

describe('engine facts: from the agent socket', () => {
  for (const enabled of [true, false])
    it(`an action.fact frame is acked; ${enabled ? 'stored and forwarded' : 'dropped while the engine is disabled'}`, async () => {
      const engine = new FakeEngine(ENGINE_URL);
      const srv = await serverControl({
        log: () => {},
        ...(enabled ? { config: engineConfig } : {}),
        env: { ROVERQA_ENGINE_TOKEN: engine.token },
        fetch: (url, init) => engine.fetch(url, init ?? {}),
      });
      try {
        const res = await fetch(`${srv.url}/api/v1/projects/prj_taskboard/runs`, {
          method: 'POST',
          headers: { authorization: `Bearer ${srv.apiToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }] }),
        });
        expect(res.status).toBe(201);
        const agent = new FakeAgent({ url: srv.url, token: srv.agentToken, name: 'facts' });
        await agent.connect();
        const assign = (await agent.waitFor((m) => m.type === 'job.assign', { includePast: true })) as {
          payload: { job: { id: string; project_id: string } };
        };
        const job = assign.payload.job;
        await agent.acked(agent.durable('job.accepted', { job_id: job.id }));
        const f = fact('afc_ws00000001', null, 1, { job_id: job.id, project_id: job.project_id });
        await agent.acked(agent.durable('action.fact', { fact: f }));
        expect(srv.control.engineFacts.waiting()).toBe(enabled ? 1 : 0);
        await srv.control.engineFacts.flush();
        expect([...engine.facts.keys()]).toEqual(enabled ? ['afc_ws00000001'] : []);
        await agent.close();
      } finally {
        await srv.cleanup();
      }
    });
});
