// Usage caps state machine: per-run and per-day caps, account caps, trip → act → clear, the queue gate.
import { type LiveEvent, UsageCapState, type UsageRecord } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { DurableControlType } from '../src/runs/runs.js';
import { ManualClock } from '../src/util/clock.js';
import { appPerAgent, testControl } from './helpers/control.js';

const P = 'prj_taskboard';
let t: ReturnType<typeof testControl>;
afterEach(() => t.close());

function setup(caps: Record<string, number | null>) {
  const clock = new ManualClock('2026-11-24T10:00:00.000Z');
  const logs: { level: string; msg: string }[] = [];
  t = testControl({ clock, log: (level, msg) => logs.push({ level, msg }) });
  const ctl = t.ctl;
  appPerAgent(ctl);
  ctl.store.putProject({ ...ctl.store.project(P), reserve_verification_slots: 0 }); // caps only
  ctl.settings.update({ usage_caps: { ...ctl.settings.get().usage_caps, ...caps } });
  const sent: { agent: string; type: DurableControlType; payload: Record<string, unknown> }[] = [];
  ctl.runs.link = {
    isConnected: () => true,
    sendDurable: (agent, type, payload) => sent.push({ agent, type, payload: payload as Record<string, unknown> }),
  };
  const events: LiveEvent[] = [];
  ctl.bus.subscribe(P, (e) => events.push(e));
  const agent = (id: string) =>
    ctl.db
      .prepare(
        "INSERT INTO agents (id, name, platform, version, status, last_heartbeat_at, created_at) VALUES (?, ?, 'linux-container', '0.1.0', 'online', ?, ?)",
      )
      .run(id, id, clock.now().toISOString(), clock.now().toISOString());
  const start = (count: number) =>
    ctl.runs.startRun(P, { fleet: [{ persona_id: 'per_explorer', count, mode: { kind: 'discovery', end: { kind: 'manual' } } }] });
  const jobs = (runId: string) => ctl.store.jobsOfRun(runId);
  /** The agent accepts its job: running from now. */
  const accept = (agentId: string, jobId: string) => {
    ctl.runs.onJobAccepted(agentId, jobId);
    ctl.runs.onJobStatus(agentId, jobId, 'running', null);
  };
  let n = 0;
  const vision = (jobId: string | null, calls = 1): UsageRecord => ({
    id: `usg_cap${String(++n).padStart(6, '0')}`,
    project_id: P,
    at: clock.now().toISOString(),
    source: 'vision',
    purpose: 'describe',
    model: 'test-vl',
    agent_id: null,
    job_id: jobId,
    session_id: null,
    persona_id: null,
    step_id: null,
    vision_endpoint_id: 'vep_localgpu',
    input_tokens: 1000,
    output_tokens: 100,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    image_count: calls,
    duration_ms: 1000,
    cost_usd: null,
  });
  const sample = (seven: number | null, five: number | null = null) =>
    ctl.usage.ingestLimitSample({
      id: `lim_cap${String(++n).padStart(6, '0')}`,
      at: clock.now().toISOString(),
      source: 'stream_rate_limit_event',
      five_hour_pct: five,
      seven_day_pct: seven,
      five_hour_resets_at: null,
      seven_day_resets_at: null,
    });
  return { logs, ctl, clock, sent, events, agent, start, jobs, accept, vision, sample };
}

const capEvents = (events: LiveEvent[]) =>
  events
    .filter((e): e is Extract<LiveEvent, { type: 'usage.cap' }> => e.type === 'usage.cap')
    .map((e) => [e.trip.cap, e.trip.cleared_at ? 'cleared' : 'tripped', e.state]);

describe('usage caps', () => {
  it('stops a run at its agent-hours cap: queued jobs cancelled, running jobs finish their step, reason recorded', () => {
    const { ctl, clock, sent, events, agent, start, jobs, accept } = setup({ run_max_agent_hours: 1 });
    agent('agt_cap1');
    const run = start(2);
    const [a, b] = jobs(run.id);
    expect(a!.status).toBe('assigned');
    expect(b!.status).toBe('queued');
    accept('agt_cap1', a!.id);

    clock.advance(59 * 60_000);
    ctl.runs.tick();
    expect(ctl.caps.state().state).toBe('ok');
    expect(capEvents(events)).toEqual([]);

    clock.advance(2 * 60_000);
    ctl.runs.tick();
    const stop = sent.find((s) => s.type === 'job.stop')!;
    expect(stop.payload).toMatchObject({ job_id: a!.id });
    expect(String(stop.payload.reason)).toMatch(/^usage cap: run run_\w+ used 1\.02 agent-hours \(cap 1\)$/);
    expect(ctl.store.job(b!.id).status).toBe('cancelled');
    expect(ctl.store.job(a!.id).status).toBe('stopping');
    expect(capEvents(events)).toEqual([['run_max_agent_hours', 'tripped', 'ok']]);
    // A second tick doesn't act again.
    ctl.runs.tick();
    expect(sent.filter((s) => s.type === 'job.stop')).toHaveLength(1);

    // The agent finishes its step and reports the job done: the run ends with end_reason usage_cap.
    ctl.runs.onJobStatus('agt_cap1', a!.id, 'cancelled', 'stopped');
    expect(ctl.store.run(run.id)).toMatchObject({ status: 'completed', end_reason: 'usage_cap' });
    ctl.runs.tick();
    expect(capEvents(events).at(-1)).toEqual(['run_max_agent_hours', 'cleared', 'ok']);
    const recorded = ctl.caps.events(10, 0).items;
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ scope: 'run', run_id: run.id, action: 'stop_run', limit: 1 });
    expect(recorded[0]!.cleared_at).not.toBeNull();
  });

  it('pauses the fleet at a daily vision-call cap and resumes the next UTC day', () => {
    const { ctl, clock, sent, events, agent, start, jobs, accept, vision } = setup({ day_max_vision_calls: 3 });
    agent('agt_cap1');
    const run = start(2);
    const [a, b] = jobs(run.id);
    accept('agt_cap1', a!.id);
    ctl.usage.ingest([vision(a!.id, 2)]);
    expect(ctl.caps.state().state).toBe('ok');
    ctl.usage.ingest([vision(a!.id, 1)]);
    // Ingest re-evaluates at once: the running job is told to stop, the fleet is paused.
    expect(ctl.caps.state()).toMatchObject({ state: 'paused', day: { vision_calls: 3 } });
    expect(sent.filter((s) => s.type === 'job.stop').map((s) => s.payload.job_id)).toEqual([a!.id]);
    expect(capEvents(events)).toEqual([['day_max_vision_calls', 'tripped', 'paused']]);

    // The agent stops; a free agent does not get the queued job while paused.
    ctl.runs.onJobStatus('agt_cap1', a!.id, 'cancelled', 'stopped');
    ctl.runs.tick();
    expect(ctl.store.job(b!.id).status).toBe('queued');
    expect(ctl.caps.canDispatch(ctl.store.job(b!.id))).toBe(false);

    clock.set('2026-11-25T00:00:01.000Z');
    ctl.runs.tick();
    expect(capEvents(events).at(-1)).toEqual(['day_max_vision_calls', 'cleared', 'ok']);
    expect(ctl.store.job(b!.id)).toMatchObject({ status: 'assigned', agent_id: 'agt_cap1' });
  });

  it('logs a cap that is reached as a warning and a cap that clears as info', () => {
    const { ctl, clock, logs, agent, start, jobs, accept, vision } = setup({ day_max_vision_calls: 1 });
    agent('agt_cap1');
    const [a] = jobs(start(1).id);
    accept('agt_cap1', a!.id);
    ctl.usage.ingest([vision(a!.id, 1)]);
    clock.set('2026-11-25T00:00:01.000Z');
    ctl.runs.tick();
    expect(logs.filter((l) => l.msg.startsWith('usage cap'))).toEqual([
      { level: 'warn', msg: expect.stringContaining('usage cap reached') },
      { level: 'info', msg: 'usage cap cleared: day_max_vision_calls' },
    ]);
  });

  it('holds new jobs above the 5-hour cap without stopping running ones', () => {
    const { ctl, sent, agent, start, jobs, accept, sample } = setup({});
    agent('agt_cap1');
    const run = start(1);
    const [a] = jobs(run.id);
    accept('agt_cap1', a!.id);
    sample(20, 85);
    expect(ctl.caps.state().state).toBe('no_new_jobs');
    expect(sent.some((s) => s.type === 'job.stop')).toBe(false);
    agent('agt_cap2');
    const run2 = start(1);
    expect(jobs(run2.id)[0]!.status).toBe('queued');
    sample(20, 10);
    expect(ctl.caps.state().state).toBe('ok');
    expect(jobs(run2.id)[0]!.status).toBe('assigned');
  });

  it('counts Claude % per run and per day from samples, ignoring window resets', () => {
    const { ctl, clock, start, agent, jobs, accept, sample, sent } = setup({ run_max_claude_pct: 5, day_max_claude_pct: 20 });
    sample(40);
    clock.advance(60_000);
    agent('agt_cap1');
    const run = start(1);
    accept('agt_cap1', jobs(run.id)[0]!.id);
    clock.advance(60_000);
    sample(42);
    expect(ctl.caps.state().runs[0]).toMatchObject({ run_id: run.id, claude_pct: 2 });
    clock.advance(60_000);
    sample(1); // 7-day window reset: not consumption
    clock.advance(60_000);
    sample(4);
    const s = ctl.caps.state();
    expect(s.runs[0]!.claude_pct).toBe(5);
    expect(s.day.claude_pct).toBe(5);
    expect(s.active.map((x) => x.cap)).toEqual(['run_max_claude_pct']);
    expect(sent.filter((x) => x.type === 'job.stop')).toHaveLength(1);
  });

  it('pauses the fleet at the account 7-day cap and answers the API', async () => {
    const { ctl, sample } = setup({ pause_fleet_seven_day_pct: 60 });
    sample(61);
    const state = UsageCapState.parse((await t.call('GET', '/api/v1/usage/caps')).body);
    expect(state).toMatchObject({ state: 'paused', account: { seven_day_pct: 61 } });
    expect(state.active[0]).toMatchObject({
      cap: 'pause_fleet_seven_day_pct',
      scope: 'account',
      reason: 'Claude 7-day usage at 61% (cap 60%)',
    });
    const page = (await t.call('GET', '/api/v1/usage/cap-events?limit=1')).body;
    expect(page.items).toHaveLength(1);
    expect(page.page).toEqual({ next_cursor: null, total: 1 });
    // Raising the cap clears it on the next evaluation.
    ctl.settings.update({ usage_caps: { ...ctl.settings.get().usage_caps, pause_fleet_seven_day_pct: 80 } });
    ctl.runs.tick();
    expect(ctl.caps.state().state).toBe('ok');
  });
});
