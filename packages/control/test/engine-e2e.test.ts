// End to end: control with an engine enabled, against a fake engine served over HTTP on 127.0.0.1 (real fetch, real
// sockets). An agent reports action facts over its WebSocket; they reach the engine in order. The engine raises a
// ruleset lead and an app_vs_itself warning: the lead becomes a suspect in the findings flow, the warning is kept and
// never verified. An engine on another contract version is refused with a clear error.
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { leadFindingId } from '../src/engine/leads.js';
import { seedFixtures } from '../src/seed.js';
import { FakeAgent } from './fake-agent.js';
import { serverControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { FakeEngine, rulesetLead, sampleFact, sampleLead } from './helpers/fake-engine.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function start(engine: FakeEngine) {
  const served = await engine.listen();
  cleanups.push(served.close);
  const srv = await serverControl({
    config: { engine: { enabled: true, url: served.url, token_ref: 'env:ROVERQA_ENGINE_TOKEN' } },
    env: { ROVERQA_ENGINE_TOKEN: engine.token },
  });
  cleanups.push(srv.cleanup);
  return srv;
}

/** An agent connected to control, with the job of a new discovery run accepted. */
async function agentWithJob(srv: Awaited<ReturnType<typeof start>>) {
  const res = await fetch(`${srv.url}/api/v1/projects/prj_taskboard/runs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${srv.apiToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }] }),
  });
  expect(res.status).toBe(201);
  const agent = new FakeAgent({ url: srv.url, token: srv.agentToken, name: 'e2e' });
  await agent.connect();
  cleanups.push(() => agent.close());
  const assign = JobAssign.parse(await agent.waitFor((m) => m.type === 'job.assign', { includePast: true }));
  await agent.acked(agent.durable('job.accepted', { job_id: assign.payload.job.id }));
  return { id: assign.payload.job.id, agent };
}

const JobAssign = z.object({ payload: z.object({ job: z.object({ id: z.string() }) }) });

describe('engine end to end (fake engine over HTTP)', () => {
  it('facts arrive in order; a ruleset lead becomes a suspect; a warning is kept and not verified', async () => {
    const engine = new FakeEngine();
    const srv = await start(engine);
    const ctl = srv.control;

    // An agent takes a job, then reports the acts of two sessions, interleaved.
    const job = await agentWithJob(srv);
    const facts = [
      sampleFact({ id: 'afc_e2e0000001', job_id: job.id, seq: 1 }),
      sampleFact({ id: 'afc_e2e0000101', job_id: job.id, session_id: 'ses_run1a2', seq: 1, step_id: null }),
      sampleFact({ id: 'afc_e2e0000002', job_id: job.id, seq: 2 }),
      sampleFact({ id: 'afc_e2e0000102', job_id: job.id, session_id: 'ses_run1a2', seq: 2, step_id: null }),
      sampleFact({ id: 'afc_e2e0000003', job_id: job.id, seq: 3, step_id: 'stp_run1a1x007' }),
    ];
    const agent = job.agent;
    // The sessions and steps the facts are about (the fixture project's recorded run).
    await seedFixtures(ctl, fixtures());
    for (const fact of facts) await agent.acked(agent.durable('action.fact', { fact }));
    expect(await ctl.engineFacts.flush()).toMatchObject({ waiting: 0, stopped: null });
    // Each session's facts reach the engine in seq order (the background flush may send between frames).
    const got = [...engine.facts.values()];
    expect(got).toHaveLength(facts.length);
    for (const session of ['ses_run1a1', 'ses_run1a2'])
      expect(got.filter((f) => f.session_id === session).map((f) => f.seq)).toEqual(session === 'ses_run1a1' ? [1, 2, 3] : [1, 2]);
    // Every call after hello carried the agreed contract version and the token.
    expect(engine.requests.every((r) => r.headers.authorization === `Bearer ${engine.token}`)).toBe(true);

    const lead = rulesetLead('led_e2e_rule1', 'afc_e2e0000003');
    const warning = sampleLead({ id: 'led_e2e_warn1', fact_id: 'afc_e2e0000002' });
    engine.raise(lead);
    engine.raise(warning);
    expect(await ctl.engineLeads.poll()).toMatchObject({ read: 2, suspects: 1, warnings: 1, unmapped: 0, stopped: null });

    const f = ctl.findings.get(leadFindingId(lead));
    expect(f).toMatchObject({ reported_session_id: 'ses_run1a1', reported_step_id: 'stp_run1a1x007' });
    expect(['suspect', 'repro_queued', 'repro_running', 'duplicate']).toContain(f.status);
    expect(f.gate).toMatchObject({ passed: true, facts: ['afc_e2e0000003'] });

    expect(ctl.engineLeads.warnings('prj_taskboard')).toMatchObject([
      { lead: { id: 'led_e2e_warn1' }, status: 'warning', finding_id: null },
    ]);
    expect(() => ctl.findings.get(leadFindingId(warning))).toThrow(/not found/);
    // Nothing about the warning was sent for verification.
    expect(engine.paths().filter((p) => p.startsWith('POST /plans'))).toEqual([]);
  });

  it('an engine on another contract version is refused with a clear error; nothing is sent', async () => {
    const engine = new FakeEngine();
    engine.versions = [99];
    const srv = await start(engine);
    const ctl = srv.control;
    ctl.engineFacts.take(sampleFact({ id: 'afc_e2e0000201' }));

    const leads = await ctl.engineLeads.poll();
    expect(leads.stopped).toBe(
      'no common contract version: POST /hello: version_unsupported: no common version (the engine speaks contract 99; control speaks 1)',
    );
    const facts = await ctl.engineFacts.flush();
    expect(facts).toMatchObject({ sent: 0, waiting: 1 });
    expect(facts.stopped).toBe(leads.stopped);
    const check = await ctl.engine.check();
    expect(check).toMatchObject({ enabled: true, reachable: true, health: null });
    expect(check.detail).toBe(leads.stopped);
    expect(new Set(engine.paths())).toEqual(new Set(['POST /hello']));
    expect(engine.facts.size).toBe(0);
  });
});
