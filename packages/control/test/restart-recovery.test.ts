// After a control crash (no graceful closeAll), agents that never reconnect must not stay busy with their jobs and
// runs running forever: startup marks them offline, and the lost-agent sweep ends their jobs.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LOST_AGENT_MS } from '../src/runs/app-instances.js';
import { ManualClock } from '../src/util/clock.js';
import { appPerAgent, testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

const KEY = 'a'.repeat(64);
let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A run with one running job held by `agentId` (status busy, heartbeat `beat`), then a crash: no closeAll. */
function crashWithBusyAgent(clock: ManualClock, agentId: string, beat: string | null) {
  dir = mkdtempSync(join(tmpdir(), 'rq-restart-'));
  const dbPath = join(dir, 'control.db');
  const t = testControl({ clock, dbPath, encryptionKey: KEY });
  appPerAgent(t.ctl);
  const run = t.ctl.runs.startRun(fixtures().project.id, {
    fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }],
  } as never);
  const [j] = t.ctl.store.jobsOfRun(run.id);
  t.ctl.db
    .prepare(
      "INSERT INTO agents (id, name, platform, version, status, current_job_id, last_heartbeat_at, created_at) VALUES (?, 'a', 'linux-container', '0', 'busy', ?, ?, ?)",
    )
    .run(agentId, j!.id, beat, clock.now().toISOString());
  t.ctl.store.putJob({ ...j!, agent_id: agentId, status: 'running', started_at: clock.now().toISOString(), app_instance: null });
  t.ctl.store.putRun({ ...t.ctl.store.run(run.id), status: 'running' });
  // A crash: the database is closed without the hub marking its agents offline.
  t.ctl.db.close();
  return { dbPath, runId: run.id, jobId: j!.id };
}

describe('startup after a crash', () => {
  for (const [name, beat] of [
    ['with a last heartbeat', '2026-11-25T11:59:50.000Z'],
    ['that never sent a heartbeat', null],
  ] as const) {
    it(`a busy agent ${name} that never reconnects: its job fails as lost and its run ends`, () => {
      const clock = new ManualClock('2026-11-25T12:00:00.000Z');
      const { dbPath, runId, jobId } = crashWithBusyAgent(clock, 'agt_gone', beat);
      const t = testControl({ clock, dbPath, encryptionKey: KEY });
      try {
        expect(t.ctl.db.prepare("SELECT status FROM agents WHERE id = 'agt_gone'").get()).toEqual({ status: 'offline' });
        clock.advance(LOST_AGENT_MS + 60_000);
        t.ctl.runs.tick();
        const job = t.ctl.store.job(jobId);
        expect(job.status).toBe('failed');
        expect(job.outcome_summary).toMatch(/agent lost/);
        expect(t.ctl.store.run(runId).status).not.toBe('running');
      } finally {
        t.close();
      }
    });
  }
});
