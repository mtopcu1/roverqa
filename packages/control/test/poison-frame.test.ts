// A durable frame that fails every time is parked, not resent forever: control stores it in dead_frames, acks it,
// fails its job with the reason, and the frames behind it arrive. A frame that fails a few times and then works is
// processed normally.
import { CloseCode, type ControlMessage, type Step } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/util/clock.js';
import { DEAD_FRAME_MAX_FAILURES, DEAD_FRAME_MIN_MS } from '../src/ws/hub.js';
import { FakeAgent } from './fake-agent.js';
import { serverControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

let srv: Awaited<ReturnType<typeof serverControl>>;
const clock = new ManualClock('2026-11-24T10:00:00.000Z');
beforeEach(async () => {
  srv = await serverControl({ clock, log: () => {} });
});
afterEach(async () => {
  await srv.cleanup();
});

async function acceptedJob() {
  const res = await fetch(`${srv.url}/api/v1/projects/prj_taskboard/runs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${srv.apiToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }] }),
  });
  const run = (await res.json()) as { id: string };
  const agent = new FakeAgent({ url: srv.url, token: srv.agentToken });
  await agent.connect();
  const assign = (await agent.waitFor((m) => m.type === 'job.assign', { includePast: true })) as Extract<
    ControlMessage,
    { type: 'job.assign' }
  >;
  const job = assign.payload.job;
  await agent.acked(agent.durable('job.accepted', { job_id: job.id }));
  const b = fixtures();
  const session = {
    ...b.sessions.find((x) => x.id === 'ses_run1a1')!,
    id: 'ses_poison1',
    job_id: job.id,
    agent_id: agent.agentId!,
    ended_at: null,
    end_reason: null,
  };
  await agent.acked(agent.durable('session.started', { session }));
  const step = b.steps.find((s) => s.session_id === 'ses_run1a1')!;
  const obs = b.observations.find((o) => o.step_id === step.id)!;
  return { agent, job, runId: run.id, step, obs };
}

/** Reconnect after each 4006 close until the agent's outbox is empty or `max` closes happened. */
async function deliver(agent: FakeAgent, max: number): Promise<number[]> {
  const codes: number[] = [];
  while (agent.outbox.length && codes.length < max) {
    const code = agent.closeCode ?? (await agent.waitClose());
    codes.push(code);
    clock.advance(DEAD_FRAME_MIN_MS / 2);
    await agent.connect();
    await new Promise((r) => setTimeout(r, 50));
  }
  return codes;
}

describe('poison durable frames', () => {
  it('a frame that always fails is parked with its reason; the frames behind it arrive', async () => {
    const { agent, job, runId, step, obs } = await acceptedJob();
    srv.control.map.ingestObservation = async () => {
      throw new Error('embedder down');
    };
    const sessionId = 'ses_poison1';
    agent.durable('observation', { observation: { ...obs, session_id: sessionId } });
    const stepSeq = agent.durable('step', { step: { ...step, job_id: job.id, run_id: runId, session_id: sessionId } satisfies Step });

    const codes = await deliver(agent, DEAD_FRAME_MAX_FAILURES + 5);
    expect(codes.every((c) => c === CloseCode.protocolError)).toBe(true);
    expect(codes.length).toBeLessThanOrEqual(DEAD_FRAME_MAX_FAILURES + 1);
    await agent.acked(stepSeq);

    const db = srv.control.db;
    const dead = db.prepare('SELECT * FROM dead_frames WHERE agent_id = ?').all(agent.agentId) as Record<string, unknown>[];
    expect(dead).toHaveLength(1);
    expect(dead[0]).toMatchObject({ type: 'observation', job_id: job.id, error: 'embedder down' });
    expect(dead[0]!.parked_at).not.toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS n FROM steps WHERE session_id = ?').get(sessionId)).toEqual({ n: 1 });
    const j = srv.control.store.job(job.id);
    expect(j.status).toBe('failed');
    expect(j.outcome_summary).toBe('frame observation rejected: embedder down');
  });

  it('a frame that fails a few times, then works, is processed and not parked', async () => {
    const { agent, job, obs } = await acceptedJob();
    const ingest = srv.control.map.ingestObservation.bind(srv.control.map);
    let fail = 2;
    srv.control.map.ingestObservation = async (o) => {
      if (fail-- > 0) throw new Error('embedder busy');
      return ingest(o);
    };
    const seq = agent.durable('observation', { observation: { ...obs, session_id: 'ses_poison1' } });
    expect(await deliver(agent, 10)).toHaveLength(2);
    await agent.acked(seq);
    expect(srv.control.db.prepare('SELECT parked_at FROM dead_frames WHERE agent_id = ?').all(agent.agentId)).toEqual([]);
    expect(srv.control.store.job(job.id).status).not.toBe('failed');
  });
});
