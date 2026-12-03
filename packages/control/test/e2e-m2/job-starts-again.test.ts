// A job that starts again after a session began, end to end over the agent protocol. A job taken off its app
// instance or off its agent is run from the start, and its agent counts the sessions from 1 again. The class covered:
// the job keeps the sessions of both tries and goes on. The session of the second try is taken like any other frame
// (no protocol error, the connection stays open), the session of the first try stays as it was stored, the same
// frame sent again changes nothing, and the job can end.
import { afterEach, describe, expect, it } from 'vitest';
import { LOST_JOB_HEARTBEATS } from '../../src/ws/hub.js';
import type { FakeAgent } from '../fake-agent.js';
import {
  beginSession,
  closeAll,
  connect,
  delivered,
  discovered,
  endJob,
  endsBlockedByApp,
  protocolErrors,
  reportsBlankStart,
  sendRecords,
  start,
  takeJob,
  type World,
} from './scenario.js';

afterEach(closeAll);

type Assign = Awaited<ReturnType<typeof takeJob>>;

/** The ways a job that began a session goes back to the queue, each as the agent's own frames. */
const WAYS = [
  {
    why: 'its app instance failed the start check',
    instances: 2,
    // The agent's start check fails, and it ends the job blocked for the app.
    requeue: async (w: World, agent: FakeAgent, assign: Assign) => {
      await reportsBlankStart(w, agent, assign);
      await endsBlockedByApp(w, agent, assign);
    },
    waiting: /failed its start screen check .* starting again on a fresh instance/,
  },
  {
    why: 'its agent lost it',
    instances: undefined,
    // The agent restarted without the job: it says it is idle, heartbeat after heartbeat, while control has the job on it.
    requeue: async (_w: World, agent: FakeAgent) => {
      for (let i = 0; i < LOST_JOB_HEARTBEATS; i++) await agent.heartbeat('idle');
    },
    waiting: /lost its agent 1 time: .* waiting to start again/,
  },
] as const;

describe('a job that starts again after a session began', () => {
  it.each(WAYS)('class: keeps the sessions of both tries and goes on ($why)', async (way) => {
    const w = await start('builtin', way.instances ? { instances: way.instances } : {});
    const agent = await connect(w);
    const sessionsOf = async (jobId: string) => {
      const res = await w.api('GET', `/api/v1/jobs/${jobId}/sessions`);
      expect(res.status).toBe(200);
      return res.body as { id: string; index: number; job_id: string; started_at: string }[];
    };

    // The first try begins the first session of the job.
    const first = await takeJob(agent);
    const one = await beginSession(w, agent, first);
    expect(one.session.index).toBe(1);
    const stored = await sessionsOf(first.job.id);
    expect(stored).toMatchObject([{ id: one.session.id, index: 1, started_at: one.session.started_at }]);
    await sendRecords(w, agent, first.job.id, discovered(first).inputs);

    // The job goes back to the queue and is placed again: the same job, from the start.
    await way.requeue(w, agent, first);
    const second = await takeJob(agent);
    expect(second.job.id).toBe(first.job.id);
    expect(second.job.outcome_summary).toMatch(way.waiting);

    // The second try begins its first session: a new session under the number the first try used.
    const two = await beginSession(w, agent, second);
    expect(two.session.index).toBe(1);
    expect(two.session.id).not.toBe(one.session.id);
    expect(protocolErrors(w)).toEqual([]);
    expect(agent.closeCode).toBeNull();
    expect(agent.connected).toBe(true);
    // Both sessions are kept, in the order they began; the first one is as it was stored.
    const kept = await sessionsOf(first.job.id);
    expect(kept.map((s) => [s.id, s.index])).toEqual([
      [one.session.id, 1],
      [two.session.id, 2],
    ]);
    expect(kept[0]).toEqual(stored[0]);
    expect(kept[1]).toMatchObject({ job_id: first.job.id, started_at: two.session.started_at });

    // The same frame sent again (an ack that was lost), and the same session under a new number: nothing changes.
    agent.sendRaw('session.started', { session: two.session }, two.seq);
    await delivered(w, agent, agent.durable('session.started', { session: two.session }));
    expect(await sessionsOf(first.job.id)).toEqual(kept);
    expect(protocolErrors(w)).toEqual([]);

    // The job goes on: what the second try records is stored, its session ends, and the job ends as its agent says.
    const seen = discovered(second);
    await sendRecords(w, agent, second.job.id, seen.records);
    const ended = agent.durable('session.ended', {
      session_id: two.session.id,
      ended_at: '2026-12-01T10:05:00.000Z',
      end_reason: 'job_end',
      continuations: 0,
      peak_context_tokens: 0,
    });
    await delivered(w, agent, ended);
    await endJob(w, agent, second.job.id);
    const job = (await w.api('GET', `/api/v1/jobs/${first.job.id}`)).body;
    expect(job).toMatchObject({ status: 'completed', outcome: { type: 'completed' } });
    expect((await sessionsOf(first.job.id)).map((s) => [s.id, s.index])).toEqual(kept.map((s) => [s.id, s.index]));
    expect((await w.api('GET', `/api/v1/runs/${w.run.id}`)).body.run.status).toBe('completed');
    expect(agent.closeCode).toBeNull();
    expect(protocolErrors(w)).toEqual([]);
  });
});
