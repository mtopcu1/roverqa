import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type AgentSession, CloseCode, type ControlMessage, type ScreenObservation, type Step } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sharedFixturesDir } from '../src/fixtures.js';
import { FakeAgent } from './fake-agent.js';
import { appPerAgent, serverControl, sessionCookie } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

type Srv = Awaited<ReturnType<typeof serverControl>>;
let srv: Srv;
let logs: { level: string; msg: string; extra: Record<string, unknown> }[] = [];

beforeEach(async () => {
  logs = [];
  srv = await serverControl({
    helloTimeoutMs: 200,
    log: (l, m, e) => {
      logs.push({ level: l, msg: m, extra: e ?? {} });
      if (process.env.DEBUG_CTL) console.log(l, m, e);
    },
  });
});
afterEach(async () => {
  await srv.cleanup();
});

const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(srv.url + path, {
    method,
    headers: { authorization: `Bearer ${srv.apiToken}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // biome-ignore lint/suspicious/noExplicitAny: test reads loosely; contract tests validate shapes.
  return { status: res.status, body: (await res.json()) as any };
};

const startDiscoveryRun = () =>
  api('POST', '/api/v1/projects/prj_taskboard/runs', {
    fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }],
  });

/** One fixture session's steps and observations, re-pointed at a live job/session. */
function scriptFor(jobId: string, runId: string, sessionId: string) {
  const b = fixtures();
  const steps = b.steps.filter((s) => s.session_id === 'ses_run1a1').sort((a, c) => a.seq - c.seq);
  const obs = new Map<string, ScreenObservation[]>();
  for (const o of b.observations) if (o.session_id === 'ses_run1a1') obs.set(o.step_id, [...(obs.get(o.step_id) ?? []), o]);
  return steps.map((s) => ({
    step: { ...s, job_id: jobId, run_id: runId, session_id: sessionId } satisfies Step,
    observations: (obs.get(s.id) ?? []).map((o) => ({ ...o, session_id: sessionId })),
  }));
}

function session(jobId: string, agentId: string): AgentSession {
  return {
    ...fixtures().sessions.find((s) => s.id === 'ses_run1a1')!,
    id: 'ses_fakeagent1',
    job_id: jobId,
    agent_id: agentId,
    ended_at: null,
    end_reason: null,
  };
}

const blob = (sha: string) => readFileSync(join(sharedFixturesDir(), 'blobs', `${sha}.png`));

describe('agent WebSocket: scripted fake agent', () => {
  it('connects, reports observations and steps, gets identities, survives disconnects without losing durable messages', async () => {
    const run = await startDiscoveryRun();
    expect(run.status).toBe(201);

    const agent = new FakeAgent({ url: srv.url, token: srv.agentToken });
    const welcome = await agent.connect();
    expect(welcome.type).toBe('welcome');
    const assign = (await agent.waitFor((m) => m.type === 'job.assign', { includePast: true })) as Extract<
      ControlMessage,
      { type: 'job.assign' }
    >;
    expect(assign.seq).toBe(1);
    expect(assign.payload.persona.id).toBe('per_explorer');
    expect(assign.payload.vision.insight.id).toBe('vep_localgpu');
    const job = assign.payload.job;
    expect(job.agent_id).toBe(agent.agentId);

    agent.durable('job.accepted', { job_id: job.id });
    agent.durable('session.started', { session: session(job.id, agent.agentId!) });
    const script = scriptFor(job.id, run.body.id, 'ses_fakeagent1');
    expect(script.length).toBeGreaterThanOrEqual(20);

    const identities: string[] = [];
    const sendStep = async (i: number, online: boolean) => {
      const { step, observations } = script[i]!;
      if (online) {
        const shas = [...new Set(observations.map((o) => o.image.sha256))];
        const { missing } = await agent.rpc('blob.missing', { sha256: shas });
        for (const sha of missing) expect((await agent.putBlob(sha, blob(sha))).status).toBe(200);
        for (const o of observations) {
          const r = await agent.rpc('screen.identify', { observation: o, predicted_screen_id: null });
          expect(r.screen?.screen_id ?? r.candidates[0]?.screen_id).toBeTruthy();
          identities.push(r.screen?.screen_id ?? 'grey');
        }
      }
      for (const o of observations) agent.durable('observation', { observation: o });
      return agent.durable('step', { step });
    };

    // Phase 1: online.
    let last = 0;
    for (let i = 0; i < 8; i++) last = await sendStep(i, true);
    await agent.acked(last);
    expect(identities.length).toBeGreaterThan(0);

    // Phase 2: control processes but the acks get lost; the agent reconnects with those frames still buffered.
    agent.dropAcks = true;
    for (let i = 8; i < 12; i++) last = await sendStep(i, true);
    await agent.waitFor((m) => m.type === 'ack' && m.payload.up_to_seq >= last, { includePast: true });
    await agent.kill();
    expect(agent.outbox.length).toBeGreaterThan(0);
    agent.dropAcks = false;
    const w2 = await agent.connect();
    expect(w2.type === 'welcome' && w2.payload.last_agent_seq).toBe(last);
    expect(agent.outbox).toHaveLength(0);
    // A stray duplicate of an already-stored frame is dropped and acked, not stored twice.
    const dup = script[8]!;
    agent.sendRaw('step', { step: dup.step }, last - 1);
    await agent.waitFor((m) => m.type === 'ack' && m.payload.up_to_seq === last);

    // Phase 3: offline. The agent buffers; control queues a durable command for it meanwhile.
    await agent.kill();
    expect((await api('POST', `/api/v1/agents/${agent.agentId}/commands`, { command: 'pause' })).body).toEqual({ queued: true });
    for (let i = 12; i < 20; i++) last = await sendStep(i, false);
    expect(agent.outbox.length).toBeGreaterThan(8);
    const commandSeen = agent.waitFor((m) => m.type === 'agent.command');
    await agent.connect();
    const cmd = (await commandSeen) as Extract<ControlMessage, { type: 'agent.command' }>;
    expect(cmd.seq).toBe(2);
    expect(cmd.payload.command).toBe('pause');
    await agent.acked(last);
    expect(agent.outbox).toHaveLength(0);

    // Everything arrived exactly once.
    const db = srv.control.db;
    const n = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { n: number }).n;
    const sentObs = script.slice(0, 20).flatMap((s) => s.observations);
    expect(n('SELECT COUNT(*) AS n FROM steps WHERE session_id = ?', 'ses_fakeagent1')).toBe(20);
    expect(n('SELECT COUNT(*) AS n FROM observations WHERE session_id = ?', 'ses_fakeagent1')).toBe(sentObs.length);
    expect(
      n(
        'SELECT COUNT(*) AS n FROM screen_members m JOIN observations o ON o.id = m.observation_id WHERE o.session_id = ?',
        'ses_fakeagent1',
      ),
    ).toBe(sentObs.length);
    expect(n('SELECT COUNT(*) AS n FROM transitions')).toBeGreaterThan(0);
    expect(srv.control.hub.outbox(agent.agentId!).every((f) => f.acked)).toBe(true);

    // Steps are served back in order.
    const steps = await api('GET', '/api/v1/sessions/ses_fakeagent1/steps?limit=500');
    expect(steps.body.items.map((s: Step) => s.seq)).toEqual(script.slice(0, 20).map((s) => s.step.seq));

    // Finish the job: the run completes with a report.
    const done = agent.durable('job.status', { job_id: job.id, status: 'completed', detail: 'explored' });
    await agent.acked(done);
    const detail = await api('GET', `/api/v1/runs/${run.body.id}`);
    expect(detail.body.run.status).toBe('completed');
    expect(detail.body.run.end_reason).toBe('done');
    expect(detail.body.run.report.steps).toBe(20);
    expect(detail.body.sessions).toHaveLength(1);
    await agent.close();
  });

  it('stops a run with a durable job.stop and resends it after a reconnect', async () => {
    const run = await startDiscoveryRun();
    const agent = new FakeAgent({ url: srv.url, token: srv.agentToken, manualAck: true });
    await agent.connect();
    const assign = (await agent.waitFor((m) => m.type === 'job.assign', { includePast: true })) as Extract<
      ControlMessage,
      { type: 'job.assign' }
    >;
    agent.ack();
    await agent.acked(agent.durable('job.accepted', { job_id: assign.payload.job.id }));
    const stopped = await api('POST', `/api/v1/runs/${run.body.id}/stop`, {});
    expect(stopped.body.status).toBe('stopping');
    await agent.waitFor((m) => m.type === 'job.stop', { includePast: true });
    // Not acked → resent on the next connection.
    await agent.kill();
    agent.lastControlSeq = 1;
    const again = agent.waitFor((m) => m.type === 'job.stop');
    await agent.connect();
    const stop = (await again) as Extract<ControlMessage, { type: 'job.stop' }>;
    expect(stop.payload.job_id).toBe(assign.payload.job.id);
    agent.ack();
    await agent.acked(agent.durable('job.status', { job_id: assign.payload.job.id, status: 'cancelled', detail: null }));
    const detail = await api('GET', `/api/v1/runs/${run.body.id}`);
    expect(detail.body.run.status).toBe('completed');
    expect(detail.body.run.end_reason).toBe('manual_stop');
    await agent.close();
  });
});

describe('agent WebSocket: lost jobs', () => {
  it('requeues a started job when its agent comes back idle (restarted): a lost agent, not a failure', async () => {
    await startDiscoveryRun();
    const agent = new FakeAgent({ url: srv.url, token: srv.agentToken });
    await agent.connect();
    const assign = (await agent.waitFor((m) => m.type === 'job.assign', { includePast: true })) as Extract<
      ControlMessage,
      { type: 'job.assign' }
    >;
    const jobId = assign.payload.job.id;
    await agent.acked(agent.durable('job.accepted', { job_id: jobId }));
    // The agent restarts: same identity, no job. One idle heartbeat is not enough (it may be a race).
    await agent.heartbeat('idle');
    expect(srv.control.store.job(jobId).status).toBe('starting');
    await agent.heartbeat('idle');
    const job = srv.control.store.job(jobId);
    // Back in the queue (and placed again at once, here on the same agent): counted as a lost agent, not a rejection.
    expect(job.status).not.toBe('failed');
    expect(job.outcome_summary).toMatch(/^lost its agent 1 time: the agent no longer runs this job/);
    expect(srv.control.runs.executorLosses(jobId)).toBe(1);
    expect(srv.control.db.prepare('SELECT COUNT(*) AS n FROM job_rejections WHERE job_id = ?').get(jobId)).toEqual({ n: 0 });
    await agent.close();
  });
});

describe('agent WebSocket: pause', () => {
  it('a paused agent that refuses a job gets it again after resume, and nothing meanwhile', async () => {
    await startDiscoveryRun();
    const agent = new FakeAgent({ url: srv.url, token: srv.agentToken });
    await agent.connect();
    const assign = (await agent.waitFor((m) => m.type === 'job.assign', { includePast: true })) as Extract<
      ControlMessage,
      { type: 'job.assign' }
    >;
    const jobId = assign.payload.job.id;
    await agent.acked(agent.durable('job.rejected', { job_id: jobId, reason: 'agent paused' }));
    expect(srv.control.store.job(jobId)).toMatchObject({ status: 'queued', agent_id: null });
    expect(logs.find((l) => l.msg === 'agent rejected job')?.extra).toMatchObject({ job_id: jobId, reason: 'agent paused' });
    expect(srv.control.store.agent(agent.agentId!)?.status).toBe('paused');
    await agent.heartbeat('paused');
    expect(srv.control.store.job(jobId).status).toBe('queued');
    // Resumed: the next idle heartbeat makes it available, and the same job comes back to it.
    const again = agent.waitFor((m) => m.type === 'job.assign' && m.payload.job.id === jobId);
    await agent.heartbeat('idle');
    await again;
    expect(srv.control.store.job(jobId).agent_id).toBe(agent.agentId);
    await agent.close();
  });
});

describe('agent WebSocket: handshake', () => {
  it('rejects a bad token with 4001', async () => {
    const agent = new FakeAgent({ url: srv.url, token: 'nope' });
    const m = await agent.connect().catch(() => null);
    expect(m === null || m.type === 'reject').toBe(true);
    expect(await agent.waitClose()).toBe(CloseCode.badToken);
  });

  it('rejects a revoked token with 4005', async () => {
    const { token, secret } = srv.control.auth.createToken('gone', 'agent');
    srv.control.auth.revoke(token.id);
    const agent = new FakeAgent({ url: srv.url, token: secret });
    await agent.connect().catch(() => null);
    expect(await agent.waitClose()).toBe(CloseCode.revoked);
  });

  it('closes live connections with 4005 when their token is revoked', async () => {
    const { token, secret } = srv.control.auth.createToken('soon gone', 'agent');
    const agent = new FakeAgent({ url: srv.url, token: secret });
    expect((await agent.connect()).type).toBe('welcome');
    const closed = agent.waitClose();
    // Revoking needs the dashboard session (an API token can't revoke tokens).
    const revoke = await fetch(`${srv.url}/api/v1/tokens/${token.id}`, {
      method: 'DELETE',
      headers: { cookie: sessionCookie(srv.control), 'content-type': 'application/json' },
    });
    expect(revoke.status).toBe(200);
    expect(await closed).toBe(CloseCode.revoked);
  });

  it('rejects an unsupported protocol version with 4002 and lists supported versions', async () => {
    const agent = new FakeAgent({ url: srv.url, token: srv.agentToken, protocolVersion: 99 });
    const m = await agent.connect();
    expect(m.type).toBe('reject');
    if (m.type === 'reject') expect(m.payload.supported_versions).toEqual([1]);
    expect(await agent.waitClose()).toBe(CloseCode.versionUnsupported);
  });

  it('closes with 4003 when no hello arrives', async () => {
    const { default: WebSocket } = await import('ws');
    const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/api/v1/agent/ws`, {
      headers: { authorization: `Bearer ${srv.agentToken}` },
    });
    const code = await new Promise<number>((r) => ws.on('close', (c) => r(c)));
    expect(code).toBe(CloseCode.helloTimeout);
  });

  it('closes with 4006 on a malformed frame', async () => {
    const agent = new FakeAgent({ url: srv.url, token: srv.agentToken });
    await agent.connect();
    agent.sendRaw('step', { nonsense: true }, 1);
    expect(await agent.waitClose()).toBe(CloseCode.protocolError);
  });

  it('welcome lists the durable frame types control takes, the optional ones included', async () => {
    const agent = new FakeAgent({ url: srv.url, token: srv.agentToken });
    const w = await agent.connect();
    expect(w.type === 'welcome' && w.payload.accepted_frames).toEqual(expect.arrayContaining(['step', 'action.fact', 'verify.attempt']));
  });

  it('acks and drops a durable frame type it does not know, and keeps the connection', async () => {
    const agent = new FakeAgent({ url: srv.url, token: srv.agentToken });
    await agent.connect();
    agent.sendRaw('from.the.future', { anything: [1, 2, 3] }, 1);
    await agent.acked(1);
    agent.sendRaw('also.new', { live: true });
    agent.sendRaw('from.the.future', { anything: [] }, 1);
    await agent.acked(1);
    expect(agent.closeCode).toBeNull();
    // The seq is spent: a reconnect resumes after it.
    await agent.close();
    const again = await agent.connect();
    expect(again.type === 'welcome' && again.payload.last_agent_seq).toBe(1);
    // A gap is still a protocol error, whatever the type.
    agent.sendRaw('from.the.future', {}, 5);
    expect(await agent.waitClose()).toBe(CloseCode.protocolError);
  });

  it('closes with 4006 on a durable seq gap', async () => {
    const agent = new FakeAgent({ url: srv.url, token: srv.agentToken });
    await agent.connect();
    agent.sendRaw('job.status', { job_id: 'job_xxxx', status: 'running', detail: null }, 5);
    expect(await agent.waitClose()).toBe(CloseCode.protocolError);
  });

  it('replaces an older connection of the same agent with 4004', async () => {
    const a = new FakeAgent({ url: srv.url, token: srv.agentToken });
    await a.connect();
    const b = new FakeAgent({ url: srv.url, token: srv.agentToken });
    b.agentId = a.agentId;
    b.resumeToken = a.resumeToken;
    const closed = a.waitClose();
    expect((await b.connect()).type).toBe('welcome');
    expect(await closed).toBe(CloseCode.replacedByNewConnection);
    await b.close();
  });

  it('answers heartbeats and marks silent agents offline', async () => {
    const agent = new FakeAgent({ url: srv.url, token: srv.agentToken });
    await agent.connect();
    expect((await agent.heartbeat('idle')).type).toBe('heartbeat.ack');
    expect(srv.control.store.agent(agent.agentId!)?.status).toBe('online');
    srv.control.db.prepare('UPDATE agents SET last_heartbeat_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', agent.agentId);
    const closed = agent.waitClose();
    srv.control.hub.checkHeartbeats();
    await closed;
    expect(srv.control.store.agent(agent.agentId!)?.status).toBe('offline');
    expect(logs.filter((l) => l.msg.startsWith('agent ')).map((l) => [l.level, l.msg, l.extra.agent_id])).toEqual([
      ['info', 'agent connected', agent.agentId],
      ['warn', 'agent offline (missed heartbeats)', agent.agentId],
    ]);
  });
});

describe('agent WebSocket: RPC methods', () => {
  it('logs every refused RPC at warn with the method, code, agent id and job id', async () => {
    const a = new FakeAgent({ url: srv.url, token: srv.agentToken, name: 'a' });
    await a.connect();
    await expect(a.rpc('blob.missing', { sha256: ['nope'] } as never)).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(a.rpc('memory.recall', { job_id: 'job_notmine01' } as never)).rejects.toBeTruthy();
    const refused = logs.filter((l) => l.msg === 'rpc refused');
    expect(refused).toHaveLength(2);
    expect(refused[0]).toMatchObject({ level: 'warn', extra: { method: 'blob.missing', code: 'invalid_params', agent_id: a.agentId } });
    expect(refused[1]).toMatchObject({ level: 'warn', extra: { method: 'memory.recall', agent_id: a.agentId, job_id: 'job_notmine01' } });
    expect(refused[1]!.extra.code).not.toBe('internal');
    await a.close();
  });

  it('serves every RPC_METHODS entry against the seeded memory', async () => {
    const { seedFixtures } = await import('../src/seed.js');
    const { RPC_METHODS } = await import('@roverqa/shared');
    await seedFixtures(srv.control, fixtures());
    // The seeded run is still running on agents that aren't connected; they'd get 10 min from control's start to
    // come back. End their jobs now so the fleet is free for this test's runs.
    for (const j of fixtures().jobs.filter((x) => x.status === 'running')) srv.control.runs.failJob(j.id, 'test: seeded agent gone');
    appPerAgent(srv.control);
    // Both discovery jobs run at once: no slot kept for verification here.
    const project = srv.control.store.project('prj_taskboard');
    srv.control.store.putProject({ ...project, reserve_verification_slots: 0 });
    const called = new Set<string>();
    const a = new FakeAgent({ url: srv.url, token: srv.agentToken, name: 'a' });
    const b = new FakeAgent({ url: srv.url, token: srv.agentToken, name: 'b' });
    await startDiscoveryRun();
    await startDiscoveryRun();
    await a.connect();
    await b.connect();
    const jobOf = async (x: FakeAgent) =>
      ((await x.waitFor((m) => m.type === 'job.assign', { includePast: true })) as Extract<ControlMessage, { type: 'job.assign' }>).payload;
    const ja = await jobOf(a);
    const jb = await jobOf(b);
    expect(ja.briefing.known_screens.length).toBe(fixtures().screens.length);
    expect(ja.briefing.known_limits).toEqual(fixtures().project.known_limits);
    const rpc = <M extends Parameters<FakeAgent['rpc']>[0]>(m: M, p: Parameters<FakeAgent['rpc']>[1] & object, who = a) => {
      called.add(m);
      return who.rpc(m, p as never);
    };

    const recall = await rpc('memory.recall', { job_id: ja.job.id });
    expect(recall.screens.length).toBe(fixtures().screens.length);
    expect(recall.screens[0]!.visits).toBeLessThanOrEqual(recall.screens.at(-1)!.visits); // least visited first
    expect(recall.vocabulary).toContain('tasks');
    expect((await rpc('memory.recall', { job_id: ja.job.id, area: 'settings' })).screens.every((s) => s.area === 'settings')).toBe(true);

    const found = await rpc('memory.find_screen', { query: 'Tasks', limit: 3 });
    expect(found.matches).toHaveLength(3);

    const target = fixtures().screens.find((s) => s.identity_key.area === 'settings')!;
    const route = await rpc('memory.route', { from_screen_id: null, to_screen_id: target.id });
    expect(route.from_start).toBe(true);
    expect(route.path.at(-1)!.to_screen_id).toBe(target.id);
    for (let i = 1; i < route.path.length; i++) expect(route.path[i]!.from_screen_id).toBe(route.path[i - 1]!.to_screen_id);
    await expect(rpc('memory.route', { from_screen_id: null, to_screen_id: 'scr_nowhere1' })).rejects.toMatchObject({ code: 'not_found' });

    const claim = await rpc('claim.acquire', { job_id: ja.job.id, area: 'Settings' });
    expect(claim).toMatchObject({ granted: true, held_by_other: false });
    expect(await rpc('claim.acquire', { job_id: jb.job.id, area: 'settings' }, b)).toMatchObject({
      granted: false,
      held_by_other: true,
      claim_id: null,
    });
    expect((await rpc('memory.recall', { job_id: jb.job.id }, b)).claimed_areas).toEqual([{ area: 'settings', mine: false }]);
    expect(await rpc('claim.release', { claim_id: claim.claim_id! })).toEqual({ released: true });
    expect(await rpc('claim.acquire', { job_id: jb.job.id, area: 'settings' }, b)).toMatchObject({ granted: true });

    const finding = fixtures().findings[0]!;
    expect(await rpc('finding.dedupe_hint', { finding_id: finding.id })).toEqual({ possible_duplicate: null });

    const member = fixtures().screen_members[0]!;
    const resolved = await rpc('screen.resolve_grey_zone', { observation_id: member.observation_id, choice_screen_id: member.screen_id });
    expect(resolved.screen_id).toBe(member.screen_id);

    const fresh = { ...fixtures().observations[0]!, id: 'obs_rpcfresh1', session_id: 'ses_run1a1' };
    const ident = await rpc('screen.identify', { observation: fresh, predicted_screen_id: null });
    expect(['matched', 'new', 'grey_zone']).toContain(ident.outcome);

    expect(await rpc('blob.missing', { sha256: [fresh.image.sha256, 'f'.repeat(64)] })).toEqual({ missing: ['f'.repeat(64)] });
    await expect(rpc('blob.missing', { sha256: ['nope'] })).rejects.toMatchObject({ code: 'invalid_params' });

    // Durable steering inputs: element outcomes and broken route edges are stored (idempotent) and acked.
    const obs0 = fixtures().observations[0]!;
    const seqO = a.durable('element.outcome', {
      outcome: {
        id: 'elo_wsout0001',
        project_id: obs0.project_id,
        job_id: ja.job.id,
        session_id: obs0.session_id,
        step_id: null,
        screen_id: null,
        observation_id: obs0.id,
        element: { label: 'Sign in', type: 'button', region: 'center card' },
        probe: 'act',
        outcome: 'exit',
        to_screen_id: null,
        to_observation_id: null,
        confidence_after: null,
        at: '2026-11-24T12:00:00.000Z',
      },
    });
    const trn = fixtures().transitions[0]!;
    const seqB = a.durable('route.edge_broken', {
      edge: {
        id: 'elo_wsbrk0001',
        project_id: obs0.project_id,
        job_id: ja.job.id,
        session_id: obs0.session_id,
        step_id: 'stp_wsbrk0001',
        transition_id: trn.id,
        expected_screen_id: trn.to_screen_id,
        actual_screen_id: null,
        observation_id: null,
        at: '2026-11-24T12:00:01.000Z',
      },
    });
    await a.acked(Math.max(seqO, seqB));
    const count = (table: string) => (srv.control.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    expect([count('element_outcomes'), count('edge_breaks')]).toEqual([1, 1]);

    // Steering RPCs (spec §21) are served by name; exercised here once the contract lists them in RPC_METHODS.
    const listed = (m: string) => m in RPC_METHODS;
    const anyRpc = (m: string, p: object, who = a) => {
      called.add(m);
      return who.rpc(m as never, p as never) as Promise<Record<string, unknown> & { targets?: { target_id: string }[] }>;
    };
    if (listed('memory.vocabulary')) expect((await anyRpc('memory.vocabulary', { job_id: ja.job.id })).areas).toContain('tasks');
    if (listed('steer.shortlist')) {
      const list = await anyRpc('steer.shortlist', { job_id: ja.job.id, screen_id: null, limit: 5 });
      expect(list.targets!.length).toBeGreaterThan(0);
      if (listed('steer.pick')) {
        const pick = await anyRpc('steer.pick', {
          job_id: ja.job.id,
          shortlist_id: list.shortlist_id,
          target_id: list.targets![0]!.target_id,
          override: null,
          free: false,
          why: 'top of the list',
        });
        expect(pick.granted).toBe(true);
        if (listed('claim.renew')) expect((await anyRpc('claim.renew', { claim_id: pick.claim_id })).renewed).toBe(true);
      }
    }

    expect([...called].sort()).toEqual(Object.keys(RPC_METHODS).sort());
    await a.close();
    await b.close();
  });
});
