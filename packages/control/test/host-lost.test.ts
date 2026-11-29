// A host that crashes (its socket drops and it never reports its agents' exits) loses its running jobs: after
// HOST_LOST_MS they go back to the queue and start on another host, instead of being held and then failed.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HOST_PROTOCOL_VERSION, type HostControlMessage, type HostResources } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { HOST_LOST_MS, type HostLink } from '../src/hosts/hosts.js';
import { EXECUTOR_LOSSES_TO_FAIL } from '../src/runs/runs.js';
import { ManualClock } from '../src/util/clock.js';
import { appPerAgent, testControl } from './helpers/control.js';

// biome-ignore lint/suspicious/noExplicitAny: tests read recorded payloads loosely.
type Sent = { hostId: string; type: HostControlMessage['type']; payload: any };

class RecordingLink implements HostLink {
  connected = new Set<string>();
  sent: Sent[] = [];
  isConnected(hostId: string) {
    return this.connected.has(hostId);
  }
  send: HostLink['send'] = (hostId, type, payload) => {
    if (!this.connected.has(hostId)) return false;
    this.sent.push({ hostId, type, payload });
    return true;
  };
  disconnect(hostId: string) {
    this.connected.delete(hostId);
  }
  starts(hostId: string) {
    return this.sent.filter((s) => s.type === 'agents.start' && s.hostId === hostId).map((s) => s.payload.agents[0].job_id as string);
  }
}

const IMAGE = 'registry.example.com/sample-app-rover:1.0.0';
const KEY = Buffer.alloc(32, 7).toString('base64');
let close: (() => void) | null = null;
afterEach(() => {
  close?.();
  close = null;
});

const resources = (at: string): HostResources => ({
  cpu_count: 8,
  cpu_load_pct: 12,
  mem_total_mb: 16_000,
  mem_used_mb: 4_000,
  disk_total_mb: 200_000,
  disk_free_mb: 120_000,
  measured_at: at,
});

function setup(dbPath?: string, clock = new ManualClock()) {
  const t = testControl({ clock, ...(dbPath ? { dbPath, encryptionKey: KEY } : {}) });
  close = t.close;
  appPerAgent(t.ctl);
  t.ctl.store.putProject({ ...t.ctl.store.project('prj_taskboard'), reserve_verification_slots: 0 });
  const link = new RecordingLink();
  t.ctl.hosts.link = link;
  const now = () => clock.now().toISOString();
  const hello = (id: string, name: string, containers: { job_id: string; container_id: string }[] = []) =>
    t.ctl.hosts.onHello(id, {
      protocol_version: HOST_PROTOCOL_VERSION,
      host_id: id,
      supervisor_version: '0.1.0',
      platform: 'docker',
      hostname: `${name}.local`,
      resources: resources(now()),
      docker: { reachable: true, version: '27.3.1', image_present: true, error: null },
      containers: containers.map((c) => ({ ...c, image: IMAGE, state: 'running' as const, exit_code: null })),
    });
  const enroll = async (name: string, max: number) => {
    clock.advance(1);
    const created = await t.call('POST', '/api/v1/hosts', {
      name,
      platform: 'docker',
      max_agents: max,
      agent_image: IMAGE,
    });
    const id = created.body.host.id as string;
    t.ctl.hosts.join({
      join_token: created.body.join_token.secret,
      hostname: `${name}.local`,
      platform: 'docker',
      supervisor_version: '0.1.0',
    });
    link.connected.add(id);
    hello(id, name);
    const req = link.sent.filter((s) => s.type === 'doctor.run' && s.hostId === id).at(-1)?.payload.request_id ?? 'x';
    t.ctl.hosts.onDoctorResult(id, req, {
      ran_at: now(),
      status: 'ok',
      checks: [{ check: 'docker', status: 'ok', detail: 'ok', fix: null }],
    });
    return id;
  };
  /** One job running on `hostId`: its container is up and its agent reported `running`. */
  const runOn = async (hostId: string) => {
    const res = await t.call('POST', '/api/v1/projects/prj_taskboard/runs', {
      fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }],
    });
    expect(res.status).toBe(201);
    const jobId = link.starts(hostId).at(-1)!;
    t.ctl.hosts.onAgentsStarted(hostId, [{ job_id: jobId, container_id: `c_${jobId}`, error: null }]);
    const agentId = t.ctl.store.job(jobId).agent_id!;
    t.ctl.runs.onJobAccepted(agentId, jobId);
    t.ctl.runs.onJobStatus(agentId, jobId, 'running', null);
    return { jobId, agentId };
  };
  /** The supervisor's socket drops without a word (the machine crashed). */
  const crash = (hostId: string) => {
    link.disconnect(hostId);
    t.ctl.hosts.onDisconnected(hostId);
  };
  const tokenRevoked = (agentId: string) => {
    const tok = (t.ctl.db.prepare('SELECT token_id FROM agents WHERE id = ?').get(agentId) as { token_id: string }).token_id;
    return t.ctl.auth.token(tok)!.revoked_at !== null;
  };
  return { t, clock, link, enroll, runOn, crash, hello, tokenRevoked };
}

describe('a crashed host', () => {
  it('its running job goes back to the queue after HOST_LOST_MS and starts on another host', async () => {
    const { t, clock, link, enroll, runOn, crash, tokenRevoked } = setup();
    const a = await enroll('box-a', 1);
    const { jobId, agentId } = await runOn(a);
    const b = await enroll('box-b', 1);
    crash(a);

    // Not before the threshold: a short network blip keeps the job where it is.
    clock.advance(HOST_LOST_MS - 10_000);
    t.ctl.hosts.tick();
    expect(t.ctl.store.job(jobId)).toMatchObject({ status: 'running', agent_id: agentId });

    clock.advance(20_000);
    t.ctl.hosts.tick();
    const job = t.ctl.store.job(jobId);
    expect(job.status).not.toBe('failed');
    expect(job.agent_id).not.toBe(agentId);
    expect(link.starts(b)).toEqual([jobId]);
    // The lost slot is freed and its agent can no longer connect.
    expect((await t.call('GET', `/api/v1/hosts/${a}`)).body.agents_running).toBe(0);
    expect(tokenRevoked(agentId)).toBe(true);
  });

  it('a host that says hello again in time keeps its jobs', async () => {
    const { t, clock, enroll, runOn, crash, hello, link } = setup();
    const a = await enroll('box-a', 1);
    const { jobId, agentId } = await runOn(a);
    crash(a);
    clock.advance(60_000);
    link.connected.add(a);
    hello(a, 'box-a', [{ job_id: jobId, container_id: `c_${jobId}` }]);
    clock.advance(HOST_LOST_MS - 10_000);
    link.disconnect(a); // offline again, but its last frame is recent
    t.ctl.hosts.tick();
    expect(t.ctl.store.job(jobId)).toMatchObject({ status: 'running', agent_id: agentId });
  });

  it('after a control restart, hosts get HOST_LOST_MS to reconnect', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roverqa-host-lost-'));
    try {
      const first = setup(join(dir, 'control.db'));
      const a = await first.enroll('box-a', 1);
      const { jobId, agentId } = await first.runOn(a);
      first.t.close();
      close = null;
      // Control was down longer than HOST_LOST_MS: the host's last frame is old.
      first.clock.advance(HOST_LOST_MS + 60_000);
      const { t, clock } = setup(join(dir, 'control.db'), first.clock);
      t.ctl.hosts.tick();
      expect(t.ctl.store.job(jobId)).toMatchObject({ status: 'running', agent_id: agentId });
      // It never comes back: the job is requeued (no other host, so it waits).
      clock.advance(HOST_LOST_MS + 10_000);
      t.ctl.hosts.tick();
      expect(t.ctl.store.job(jobId)).toMatchObject({ status: 'queued', agent_id: null });
    } finally {
      close?.();
      close = null;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a lost host is not an agent rejection: the job fails only after its own loss limit, and says why', async () => {
    expect(EXECUTOR_LOSSES_TO_FAIL).toBe(3);
    const { t, clock, link, enroll, runOn, crash } = setup();
    let host = await enroll('box-0', 1);
    const { jobId } = await runOn(host);
    for (let i = 1; i <= EXECUTOR_LOSSES_TO_FAIL; i++) {
      crash(host);
      const next = await enroll(`box-${i}`, 1);
      clock.advance(HOST_LOST_MS + 10_000);
      t.ctl.hosts.tick();
      const job = t.ctl.store.job(jobId);
      if (i < EXECUTOR_LOSSES_TO_FAIL) {
        expect(job.status).not.toBe('failed');
        expect(job.outcome_summary).toMatch(new RegExp(`^lost its agent ${i} time`));
        // Placed on the next host: the job runs there.
        expect(link.starts(next).at(-1)).toBe(jobId);
        t.ctl.hosts.onAgentsStarted(next, [{ job_id: jobId, container_id: `c_${jobId}_${i}`, error: null }]);
        const agentId = t.ctl.store.job(jobId).agent_id!;
        t.ctl.runs.onJobAccepted(agentId, jobId);
        t.ctl.runs.onJobStatus(agentId, jobId, 'running', null);
      } else {
        expect(job.status).toBe('failed');
        expect(job.outcome_summary).toMatch(/^lost its agent 3 times: host box-\d offline for more than 3 min/);
        expect(job.outcome_summary).not.toMatch(/rejected/);
      }
      host = next;
    }
    const rejections = t.ctl.db.prepare('SELECT COUNT(*) AS n FROM job_rejections WHERE job_id = ?').get(jobId) as { n: number };
    expect(rejections.n).toBe(0);
  });

  it('a job that fails on its first rejection is requeued when its host is lost', async () => {
    const { t, clock, enroll, runOn, crash } = setup();
    // As for a repro cause analysis job: any rejection by an agent fails it at once.
    t.ctl.runs.failOnReject = () => true;
    const a = await enroll('box-a', 1);
    const { jobId } = await runOn(a);
    crash(a);
    clock.advance(HOST_LOST_MS + 10_000);
    t.ctl.hosts.tick();
    expect(t.ctl.store.job(jobId)).toMatchObject({ status: 'queued', agent_id: null });
  });
});
