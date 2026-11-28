// Control logs the lifecycle of runs, jobs and agents with stable id fields (run_id, job_id, agent_id, project_id).
import { afterEach, describe, expect, it } from 'vitest';
import { noopFindingsFlow } from '../src/findings/findings.js';
import { ManualClock } from '../src/util/clock.js';
import { appPerAgent, testControl } from './helpers/control.js';
import { seedParents } from './helpers/env.js';

const P = 'prj_taskboard';
let t: ReturnType<typeof testControl>;
afterEach(() => t.close());

function setup() {
  const clock = new ManualClock('2026-11-28T10:00:00.000Z');
  const logs: { level: string; msg: string; extra: Record<string, unknown> }[] = [];
  t = testControl({ clock, log: (level, msg, extra) => logs.push({ level, msg, extra: extra ?? {} }) });
  seedParents({ db: t.ctl.db, store: t.ctl.store } as never);
  t.ctl.db.prepare("UPDATE jobs SET status = 'completed' WHERE status NOT IN ('completed', 'failed', 'cancelled')").run();
  t.ctl.db.prepare("UPDATE agents SET status = 'offline', current_job_id = NULL").run();
  t.ctl.findings.flow = noopFindingsFlow;
  appPerAgent(t.ctl, P);
  t.ctl.runs.link = { isConnected: () => true, sendDurable: () => {} };
  t.ctl.db
    .prepare(
      "INSERT INTO agents (id, name, platform, version, status, last_heartbeat_at, created_at) VALUES ('agt_life1', 'agt_life1', 'linux-container', '0.1.0', 'online', ?, ?)",
    )
    .run(clock.now().toISOString(), clock.now().toISOString());
  const lifecycle = () => logs.filter((l) => ['run started', 'run ended', 'job failed', 'job requeued'].includes(l.msg));
  return { logs, lifecycle };
}

describe('lifecycle log', () => {
  it('start run → job fails → run ends: one line each, with run_id', () => {
    const { lifecycle } = setup();
    const run = t.ctl.runs.startRun(P, {
      fleet: [{ persona_id: 'per_explorer', count: 1, mode: { kind: 'discovery', end: { kind: 'manual' } } }],
    });
    const [job] = t.ctl.store.jobsOfRun(run.id);
    expect(job!.agent_id).toBe('agt_life1');
    t.ctl.runs.onJobStatus('agt_life1', job!.id, 'failed', 'Chromium crashed');
    expect(lifecycle().map((l) => [l.level, l.msg])).toEqual([
      ['info', 'run started'],
      ['warn', 'job failed'],
      ['info', 'run ended'],
    ]);
    for (const l of lifecycle()) expect(l.extra).toMatchObject({ run_id: run.id, project_id: P });
    expect(lifecycle()[0]!.extra).toMatchObject({ jobs: 1 });
    expect(lifecycle()[1]!.extra).toMatchObject({ job_id: job!.id, agent_id: 'agt_life1', outcome: 'Chromium crashed' });
    expect(lifecycle()[2]!.extra).toMatchObject({ status: expect.any(String) });
  });

  it('logs a job that goes back to the queue, with the status it left', () => {
    const { lifecycle } = setup();
    const run = t.ctl.runs.startRun(P, {
      fleet: [{ persona_id: 'per_explorer', count: 1, mode: { kind: 'discovery', end: { kind: 'manual' } } }],
    });
    const [job] = t.ctl.store.jobsOfRun(run.id);
    t.ctl.runs.onJobRejected('agt_life1', job!.id, 'the agent is busy');
    expect(lifecycle().find((l) => l.msg === 'job requeued')?.extra).toMatchObject({
      job_id: job!.id,
      run_id: run.id,
      from: 'assigned',
    });
  });
});
