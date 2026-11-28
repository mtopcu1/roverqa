// Control is wired after construction (runs.link, caps.actions, …). A missing wire must fail loudly, not do nothing.
import { afterEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/util/clock.js';
import { appPerAgent, testControl } from './helpers/control.js';

const P = 'prj_taskboard';
let t: ReturnType<typeof testControl>;
afterEach(() => t.close());

function setup() {
  const clock = new ManualClock('2026-11-24T10:00:00.000Z');
  t = testControl({ clock });
  appPerAgent(t.ctl);
  const now = clock.now().toISOString();
  t.ctl.db
    .prepare(
      "INSERT INTO agents (id, name, platform, version, status, last_heartbeat_at, created_at) VALUES ('agt_w1', 'w1', 'linux-container', '0.1.0', 'online', ?, ?)",
    )
    .run(now, now);
  return t.ctl;
}

describe('control wiring', () => {
  it('a built control has every wire set', () => {
    const ctl = setup();
    expect(() => ctl.assertWired()).not.toThrow();
  });

  it('names each missing wire', () => {
    const ctl = setup();
    ctl.runs.link = null;
    ctl.caps.actions = null;
    expect(() => ctl.assertWired()).toThrow(/control wiring incomplete: .*runs\.link.*caps\.actions/);
  });

  it('an agent command without runs.link throws instead of reporting success', () => {
    const ctl = setup();
    ctl.runs.link = null;
    expect(() => ctl.runs.commandAgent('agt_w1', 'pause')).toThrow(/control wiring incomplete: runs\.link/);
  });

  it('stopping a running job without runs.link throws and leaves the job as it was', () => {
    const ctl = setup();
    ctl.runs.link = { isConnected: () => true, sendDurable: () => undefined };
    const run = ctl.runs.startRun(P, {
      fleet: [{ persona_id: 'per_explorer', count: 1, mode: { kind: 'discovery', end: { kind: 'manual' } } }],
    });
    const job = ctl.store.jobsOfRun(run.id)[0]!;
    ctl.runs.tick();
    ctl.runs.onJobAccepted('agt_w1', job.id);
    ctl.runs.onJobStatus('agt_w1', job.id, 'running', null);
    ctl.runs.link = null;
    expect(() => ctl.runs.commandAgent('agt_w1', 'stop')).toThrow(/control wiring incomplete: runs\.link/);
    expect(ctl.store.job(job.id).status).toBe('running');
  });
});
