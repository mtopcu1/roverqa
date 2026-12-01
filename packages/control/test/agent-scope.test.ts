// Agent scoping: an agent may only write to and read from its own jobs. Another agent's token (or an agent whose
// target app hijacked it) must not plant steps, findings, sessions or usage in someone else's job, nor read its memory.
import type { AgentMessage, AgentSession, ControlMessage, RpcParams, Step, SuspectReport, UsageRecord } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedFixtures } from '../src/seed.js';
import { AgentScope } from '../src/ws/scope.js';
import { FakeAgent } from './fake-agent.js';
import { appPerAgent, serverControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

type Srv = Awaited<ReturnType<typeof serverControl>>;
let srv: Srv;

beforeEach(async () => {
  srv = await serverControl({ helloTimeoutMs: 500, log: () => {} });
});
afterEach(async () => {
  await srv.cleanup();
});

const startDiscoveryRun = async () => {
  const res = await fetch(`${srv.url}/api/v1/projects/prj_taskboard/runs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${srv.apiToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }] }),
  });
  expect(res.status).toBe(201);
};

type Assign = Extract<ControlMessage, { type: 'job.assign' }>['payload'];
const jobOf = async (x: FakeAgent): Promise<Assign> =>
  ((await x.waitFor((m) => m.type === 'job.assign', { includePast: true })) as Extract<ControlMessage, { type: 'job.assign' }>).payload;

const base = () =>
  fixtures()
    .steps.filter((s) => s.session_id === 'ses_run1a1')
    .sort((a, c) => a.seq - c.seq)[0]!;

function session(id: string, jobId: string, agentId: string): AgentSession {
  return {
    ...fixtures().sessions.find((s) => s.id === 'ses_run1a1')!,
    id,
    job_id: jobId,
    agent_id: agentId,
    ended_at: null,
    end_reason: null,
  };
}
function step(id: string, a: Assign, sessionId: string): Step {
  return { ...base(), id, job_id: a.job.id, run_id: a.job.run_id!, session_id: sessionId };
}
function suspect(a: Assign, sessionId: string, st: Step): SuspectReport {
  return {
    finding_id: 'fnd_forged0001',
    project_id: a.job.project_id,
    job_id: a.job.id,
    session_id: sessionId,
    step_id: st.id,
    screen_id: null,
    title: 'Forged finding',
    severity: 'S1',
    expected: 'x',
    actual: 'y',
    reported_steps: 'z',
    symptom_check: 'Is it broken?',
    evidence: [{ kind: 'screenshot', image: st.screenshot_after, step_id: st.id, caption: 'x' }],
    reported_at: new Date().toISOString(),
    gate: null,
  };
}
function usage(a: Assign, agentId: string): UsageRecord {
  return {
    id: 'usg_forged0001',
    project_id: a.job.project_id,
    at: new Date().toISOString(),
    source: 'brain',
    purpose: 'brain_turn',
    model: 'm',
    agent_id: agentId,
    job_id: a.job.id,
    session_id: null,
    persona_id: null,
    step_id: null,
    vision_endpoint_id: null,
    input_tokens: 1,
    output_tokens: 1,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    image_count: 0,
    duration_ms: 1,
    cost_usd: 1000,
  };
}

describe('agent scoping', () => {
  it("drops (and acks) durable messages about another agent's job, and refuses RPCs on it", async () => {
    appPerAgent(srv.control);
    // Two discovery jobs on two agents: no slot kept for verification (Project.reserve_verification_slots).
    srv.control.store.putProject({ ...srv.control.store.project('prj_taskboard'), reserve_verification_slots: 0 });
    await startDiscoveryRun();
    await startDiscoveryRun();
    const victim = new FakeAgent({ url: srv.url, token: srv.agentToken, name: 'victim' });
    const rogue = new FakeAgent({ url: srv.url, token: srv.agentToken, name: 'rogue' });
    await victim.connect();
    await rogue.connect();
    const v = await jobOf(victim);
    const r = await jobOf(rogue);
    expect(v.job.id).not.toBe(r.job.id);

    victim.durable('job.accepted', { job_id: v.job.id });
    victim.durable('session.started', { session: session('ses_victim0001', v.job.id, victim.agentId!) });
    await victim.acked(victim.durable('step', { step: step('stp_victim0001', v, 'ses_victim0001') }));
    const claim = await victim.rpc('claim.acquire', { job_id: v.job.id, area: 'settings' });
    expect(claim.granted).toBe(true);

    rogue.durable('job.accepted', { job_id: r.job.id });
    rogue.durable('session.started', { session: session('ses_rogue00001', r.job.id, rogue.agentId!) });

    // Writes aimed at the victim's job: every one is acked (the rogue's outbox keeps moving) and none is stored.
    rogue.durable('step', { step: step('stp_forged0001', v, 'ses_victim0001') });
    rogue.durable('step', { step: { ...step('stp_forged0002', r, 'ses_victim0001') } }); // own job, victim's session
    rogue.durable('step', { step: { ...step('stp_forged0003', r, 'ses_rogue00001'), run_id: v.job.run_id! } }); // wrong run
    const vStep = step('stp_victim0001', v, 'ses_victim0001');
    rogue.durable('finding.suspect', { suspect: suspect(v, 'ses_victim0001', vStep) });
    rogue.durable('usage', { records: [usage(v, rogue.agentId!)] });
    rogue.durable('usage', { records: [{ ...usage(r, victim.agentId!), id: 'usg_forged0002' }] }); // someone else's agent id
    rogue.durable('session.started', { session: session('ses_victim0001', v.job.id, rogue.agentId!) });
    rogue.durable('session.started', { session: session('ses_victim0001', r.job.id, rogue.agentId!) }); // take over by id
    rogue.durable('session.ended', {
      session_id: 'ses_victim0001',
      ended_at: new Date().toISOString(),
      end_reason: 'job_end',
      continuations: 0,
      peak_context_tokens: 0,
    });
    // Its own step still goes through.
    await rogue.acked(rogue.durable('step', { step: step('stp_rogue00001', r, 'ses_rogue00001') }));

    const db = srv.control.db;
    const n = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { n: number }).n;
    expect(n("SELECT COUNT(*) AS n FROM steps WHERE id LIKE 'stp_forged%'")).toBe(0);
    expect(n('SELECT COUNT(*) AS n FROM steps WHERE id = ?', 'stp_rogue00001')).toBe(1);
    expect(n('SELECT COUNT(*) AS n FROM findings WHERE id = ?', 'fnd_forged0001')).toBe(0);
    expect(n("SELECT COUNT(*) AS n FROM usage_records WHERE id LIKE 'usg_forged%'")).toBe(0);
    const vs = db.prepare('SELECT job_id, agent_id, ended_at FROM sessions WHERE id = ?').get('ses_victim0001');
    expect(vs).toEqual({ job_id: v.job.id, agent_id: victim.agentId, ended_at: null });

    // Reads and claim changes on the victim's job are refused.
    await expect(rogue.rpc('memory.recall', { job_id: v.job.id })).rejects.toMatchObject({ code: 'not_found' });
    await expect(rogue.rpc('claim.acquire', { job_id: v.job.id, area: 'tasks' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(rogue.rpc('claim.release', { claim_id: claim.claim_id! })).rejects.toMatchObject({ code: 'not_found' });
    expect(n('SELECT COUNT(*) AS n FROM claims WHERE id = ? AND released_at IS NULL', claim.claim_id)).toBe(1);
    // ...while the rogue's own job works as before.
    expect((await rogue.rpc('memory.recall', { job_id: r.job.id })).claimed_areas).toEqual([{ area: 'settings', mine: false }]);

    await victim.close();
    await rogue.close();
  });

  it("drops repro progress for another agent's job or another finding", async () => {
    appPerAgent(srv.control);
    srv.control.store.putProject({ ...srv.control.store.project('prj_taskboard'), reserve_verification_slots: 0 });
    await startDiscoveryRun();
    await startDiscoveryRun();
    const victim = new FakeAgent({ url: srv.url, token: srv.agentToken, name: 'victim' });
    const rogue = new FakeAgent({ url: srv.url, token: srv.agentToken, name: 'rogue' });
    await victim.connect();
    await rogue.connect();
    const v = await jobOf(victim);
    const r = await jobOf(rogue);
    // Make both jobs repro jobs of a fixture finding, so only the agent decides.
    srv.control.db.prepare("UPDATE jobs SET finding_id = 'fnd_tb0001' WHERE id IN (?, ?)").run(v.job.id, r.job.id);
    const progress = (jobId: string, findingId = 'fnd_tb0001') => ({
      job_id: jobId,
      finding_id: findingId,
      attempt: 0,
      attempts: 3,
      phase: 'replay' as const,
      step: 1,
      steps: 4,
      expected_screen: 'Forged screen',
    });
    rogue.sendRaw('repro.progress', progress(v.job.id)); // someone else's job
    rogue.sendRaw('repro.progress', progress(r.job.id, 'fnd_tb0004')); // own job, another finding
    await rogue.rpc('memory.recall', { job_id: r.job.id }); // frames are handled in order: the two above are done
    expect(srv.control.pipeline.progressOf(v.job.id)).toBeNull();
    expect(srv.control.pipeline.progressOf(r.job.id)).toBeNull();
    // Its own job and finding still go through.
    rogue.sendRaw('repro.progress', progress(r.job.id));
    await rogue.rpc('memory.recall', { job_id: r.job.id });
    expect(srv.control.pipeline.progressOf(r.job.id)).toMatchObject({ job_id: r.job.id, step: 1 });
    await victim.close();
    await rogue.close();
  });

  it("drops (and acks) repro results and analyses that name a finding other than the job's", async () => {
    appPerAgent(srv.control);
    srv.control.store.putProject({ ...srv.control.store.project('prj_taskboard'), reserve_verification_slots: 0 });
    await startDiscoveryRun();
    await startDiscoveryRun();
    const victim = new FakeAgent({ url: srv.url, token: srv.agentToken, name: 'victim' });
    const rogue = new FakeAgent({ url: srv.url, token: srv.agentToken, name: 'rogue' });
    await victim.connect();
    await rogue.connect();
    const v = await jobOf(victim);
    const r = await jobOf(rogue);
    // Two fixture findings (only the finding rows: FKs off for the seed, as their sessions and steps aren't loaded).
    const b = fixtures();
    const only = Object.fromEntries(Object.entries(b).map(([k, x]) => [k, Array.isArray(x) ? [] : x])) as unknown as typeof b;
    srv.control.db.pragma('foreign_keys = OFF');
    await seedFixtures(srv.control, { ...only, findings: b.findings.filter((f) => ['fnd_tb0001', 'fnd_tb0004'].includes(f.id)) });
    srv.control.db.pragma('foreign_keys = ON');
    // The rogue holds a repro job of its own finding; the victim's finding is another one (in a job of its own).
    srv.control.db.prepare("UPDATE jobs SET finding_id = 'fnd_tb0001' WHERE id = ?").run(r.job.id);
    srv.control.db.prepare("UPDATE jobs SET finding_id = 'fnd_tb0004' WHERE id = ?").run(v.job.id);
    const db = srv.control.db;
    const attempts = (findingId: string) =>
      (db.prepare('SELECT COUNT(*) AS n FROM repro_attempts WHERE finding_id = ?').get(findingId) as { n: number }).n;
    const victimBefore = srv.control.findings.get('fnd_tb0004');
    const attemptsBefore = attempts('fnd_tb0004');
    const at = new Date().toISOString();
    const attempt = (id: string, jobId: string) => ({
      id,
      job_id: jobId,
      index: 0,
      mode: 'replay' as const,
      note: null,
      started_at: at,
      ended_at: at,
      outcome: 'reproduced' as const,
      failed_at_step: null,
      vision_check: { question: 'Is it broken?', answer: 'yes' as const, explanation: 'forged', image: base().screenshot_after },
    });

    rogue.durable('job.accepted', { job_id: r.job.id });
    await rogue.acked(rogue.durable('session.started', { session: session('ses_rogue00001', r.job.id, rogue.agentId!) }));
    // Own job, the victim's finding: refused for both message types.
    const forged = [
      rogue.durable('repro.result', { finding_id: 'fnd_tb0004', attempt: attempt('rep_forged0001', r.job.id) }),
      rogue.durable('repro.analysis', { finding_id: 'fnd_tb0004', job_id: r.job.id, layer: 'recorded', candidates: [], error: 'forged' }),
      // The victim's job, named directly: refused too.
      rogue.durable('repro.result', { finding_id: 'fnd_tb0004', attempt: attempt('rep_forged0002', v.job.id) }),
      rogue.durable('repro.analysis', { finding_id: 'fnd_tb0004', job_id: v.job.id, layer: 'recorded', candidates: [], error: 'forged' }),
    ];
    // Every one is acked: the rogue's outbox keeps moving.
    for (const seq of forged) await rogue.acked(seq);

    expect(db.prepare("SELECT COUNT(*) AS n FROM repro_attempts WHERE id LIKE 'rep_forged%'").get()).toEqual({ n: 0 });
    expect(attempts('fnd_tb0004')).toBe(attemptsBefore);
    const victimAfter = srv.control.findings.get('fnd_tb0004');
    expect(victimAfter.status).toBe(victimBefore.status);
    expect(victimAfter.repro_analysis).toEqual(victimBefore.repro_analysis);
    expect(victimAfter.history).toEqual(victimBefore.history);

    // The rogue's own finding through its own job still goes through.
    await rogue.acked(rogue.durable('repro.result', { finding_id: 'fnd_tb0001', attempt: attempt('rep_rogue00001', r.job.id) }));
    expect(db.prepare('SELECT finding_id FROM repro_attempts WHERE id = ?').get('rep_rogue00001')).toEqual({ finding_id: 'fnd_tb0001' });

    // The scope check itself, message by message: each is refused before it reaches a handler (which may or may not
    // catch it a second time).
    const scope = new AgentScope(db);
    const check = (type: string, payload: unknown) => () => scope.durable(rogue.agentId!, { type, payload } as unknown as AgentMessage);
    const refused = /is not part of this agent's jobs/;
    const analysis = (finding_id: string) => ({ finding_id, job_id: r.job.id, layer: 'recorded', candidates: [], error: null });
    expect(check('repro.analysis', analysis('fnd_tb0004'))).toThrow(refused);
    expect(check('repro.analysis', analysis('fnd_tb0001'))).not.toThrow();
    expect(check('repro.result', { finding_id: 'fnd_tb0004', attempt: attempt('rep_unit00001', r.job.id) })).toThrow(refused);
    expect(check('repro.result', { finding_id: 'fnd_tb0001', attempt: attempt('rep_unit00002', r.job.id) })).not.toThrow();
    const own = { job_id: r.job.id, project_id: 'prj_taskboard', session_id: 'ses_rogue00001' };
    for (const [type, key] of [
      ['element.outcome', 'outcome'],
      ['route.edge_broken', 'edge'],
      ['action.fact', 'fact'],
    ] as const) {
      expect(check(type, { [key]: own })).not.toThrow();
      expect(check(type, { [key]: { ...own, project_id: 'prj_other0001' } })).toThrow(refused); // another project
      expect(check(type, { [key]: { ...own, job_id: v.job.id } })).toThrow(refused); // the victim's job
      expect(check(type, { [key]: { ...own, session_id: 'ses_nosuch0001' } })).toThrow(refused); // no such session
    }
    // A replay fact has no session: its job decides.
    expect(check('action.fact', { fact: { ...own, session_id: null } })).not.toThrow();
    expect(check('action.fact', { fact: { ...own, session_id: null, job_id: v.job.id } })).toThrow(refused);
    expect(check('verify.attempt', { attempt: { job_id: r.job.id } })).not.toThrow();
    expect(check('verify.attempt', { attempt: { job_id: v.job.id } })).toThrow(refused);
    expect(check('observation', { observation: { project_id: 'prj_taskboard', session_id: 'ses_rogue00001' } })).not.toThrow();
    expect(check('observation', { observation: { project_id: 'prj_other0001', session_id: 'ses_rogue00001' } })).toThrow(refused);

    await victim.close();
    await rogue.close();
  });

  it("refuses project-wide writes and reads once the agent's job in that project has ended", async () => {
    await startDiscoveryRun();
    const agent = new FakeAgent({ url: srv.url, token: srv.agentToken, name: 'scoped' });
    await agent.connect();
    const a = await jobOf(agent);
    agent.durable('job.accepted', { job_id: a.job.id });
    await agent.acked(agent.durable('session.started', { session: session('ses_scoped0001', a.job.id, agent.agentId!) }));

    const db = srv.control.db;
    let now = Date.now();
    const scope = new AgentScope(db, () => now);
    const refused = /is not part of this agent's jobs/;
    const P = a.job.project_id;
    const observation = { project_id: P, session_id: 'ses_scoped0001' };
    const durable = (type: string, payload: unknown) => () => scope.durable(agent.agentId!, { type, payload } as unknown as AgentMessage);
    const identify = () =>
      scope.rpc(agent.agentId!, 'screen.identify', { observation, predicted_screen_id: null } as unknown as RpcParams<'screen.identify'>);
    const projectUsage = { records: [{ ...usage(a, agent.agentId!), job_id: null }] };
    const jobUsage = { records: [usage(a, agent.agentId!)] };

    // While the job runs, all of these are the agent's own.
    expect(durable('observation', { observation })).not.toThrow();
    expect(durable('usage', projectUsage)).not.toThrow();
    expect(identify).not.toThrow();

    // The job ends.
    db.prepare("UPDATE jobs SET status = 'completed', ended_at = ? WHERE id = ?").run(new Date(now).toISOString(), a.job.id);

    // Right after: the agent's outbox may still hold messages it wrote during the job, so durables are kept; a live
    // call (RPC) about the project is refused at once.
    now += 60_000;
    expect(durable('observation', { observation })).not.toThrow();
    expect(durable('usage', projectUsage)).not.toThrow();
    expect(identify).toThrow(refused);

    // Long after: project-wide durables are refused too. Usage of the agent's own (ended) job is still accounted.
    now += 24 * 60 * 60_000;
    expect(durable('observation', { observation })).toThrow(refused);
    expect(durable('usage', projectUsage)).toThrow(refused);
    expect(identify).toThrow(refused);
    expect(durable('usage', jobUsage)).not.toThrow();

    await agent.close();
  });

  it("refuses an agent that claims another agent's id with the same token", async () => {
    await startDiscoveryRun();
    const victim = new FakeAgent({ url: srv.url, token: srv.agentToken, name: 'victim', manualAck: true });
    expect((await victim.connect()).type).toBe('welcome');
    const v = await jobOf(victim);
    // Same (shared) token, the victim's id, but not its resume token.
    for (const resumeToken of [null, 'guessed-token']) {
      const rogue = new FakeAgent({ url: srv.url, token: srv.agentToken, name: 'rogue' });
      rogue.agentId = victim.agentId;
      rogue.resumeToken = resumeToken;
      const reply = await rogue.connect();
      expect(reply).toMatchObject({ type: 'reject', payload: { code: 'bad_token' } });
      expect(rogue.received.some((m) => m.type === 'job.assign')).toBe(false);
      await rogue.close();
    }
    // The victim keeps its connection and its job.
    expect(victim.connected).toBe(true);
    expect(victim.closeCode).toBeNull();
    expect(srv.control.db.prepare('SELECT current_job_id FROM agents WHERE id = ?').get(victim.agentId)).toEqual({
      current_job_id: v.job.id,
    });
    // The real agent resumes with its own token and gets its unacked job back.
    await victim.close();
    victim.lastControlSeq = 0; // never acked: control resends the job
    const since = victim.received.length;
    expect((await victim.connect()).type).toBe('welcome');
    const again = await victim.waitFor((m) => m.type === 'job.assign', { since });
    expect((again as Extract<ControlMessage, { type: 'job.assign' }>).payload.job.id).toBe(v.job.id);
    // Only a hash of the resume token is stored.
    const stored = srv.control.db.prepare('SELECT resume_token FROM agents WHERE id = ?').get(victim.agentId) as { resume_token: string };
    expect(stored.resume_token).not.toContain(victim.resumeToken!);
    await victim.close();
  });

  it('still resumes an agent whose row holds a plain resume token from before hashing', async () => {
    const a = new FakeAgent({ url: srv.url, token: srv.agentToken });
    await a.connect();
    await a.close();
    srv.control.db.prepare('UPDATE agents SET resume_token = ? WHERE id = ?').run('legacy-plain-token', a.agentId);
    a.resumeToken = 'legacy-plain-token';
    expect((await a.connect()).type).toBe('welcome');
    // ...and the row now holds a hash.
    const row = srv.control.db.prepare('SELECT resume_token FROM agents WHERE id = ?').get(a.agentId) as { resume_token: string };
    expect(row.resume_token.startsWith('sha256:')).toBe(true);
    await a.close();
    expect((await a.connect()).type).toBe('welcome');
    await a.close();
  });
});
