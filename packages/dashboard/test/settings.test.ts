// Settings: the pure view helpers, and the fixture adapter's secrets, health and host-enrollment behaviour.
import { API_ROUTES, type Host, JOIN_TOKEN_TTL_MS, type OperationId, type SecretMeta } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { createFixtureApi, ENROLL_STEPS_MS } from '../src/data/fixtures.js';
import {
  agentsThatFit,
  checkedAgo,
  checkSource,
  connectionChecklist,
  healthHeadline,
  hostAgents,
  hostBadge,
  hostLoad,
  hostSlotRows,
  hostsSummary,
  hostUpdateLine,
  joinTokenExpiry,
  lastSeen,
  secretAge,
  secretNameOf,
  secretUsage,
  shortImage,
  usedBy,
  visionTestItems,
} from '../src/data/settings-view.js';
import { loadBundle, loadHosts, loadSettings } from './load.js';

const T = Date.parse('2026-11-24T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const DAY = 86_400_000;

const schemaOf = (op: OperationId) => API_ROUTES.find((r) => r.operationId === op)!.response as z.ZodType;
// The sample host's own slots dropped, so agents_running counts unless a test passes slots.
const host = (over: Partial<Host> = {}): Host => ({ ...loadHosts()[0]!, slots: undefined, ...over });

describe('settings view: health', () => {
  it('summarises checks for the sidebar', () => {
    expect(healthHeadline({ ok: 6, warn: 0, fail: 0, checked_at: iso(T) })).toBe('All checks OK');
    expect(healthHeadline({ ok: 6, warn: 1, fail: 0, checked_at: iso(T) })).toBe('1 warning');
    expect(healthHeadline({ ok: 4, warn: 2, fail: 1, checked_at: iso(T) })).toBe('1 failing · 2 warnings');
    expect(healthHeadline({ ok: 0, warn: 0, fail: 0, checked_at: null })).toBe('Not checked yet');
  });

  it('says when checks last ran', () => {
    expect(checkedAgo(iso(T - 30_000), T)).toBe('checked 30 s ago');
    expect(checkedAgo(null, T)).toBe('not checked yet');
  });

  it('target app rows: who checked and the projects on the app', () => {
    expect(checkSource({ source: { by: 'host', name: 'gpu-box', at: iso(T - 12_000) } }, T)).toBe('checked by host gpu-box, 12 s ago');
    expect(checkSource({ source: { by: 'agent', name: 'gpu-box-3', at: iso(T - 120_000) } }, T)).toMatch(
      /^reported by agent gpu-box-3 at job start, /,
    );
    expect(checkSource({ source: { by: 'control', name: null, at: iso(T) } }, T)).toBe('checked by control, 0 s ago');
    expect(checkSource({ source: null }, T)).toBeNull();
    expect(usedBy({ used_by: [{ project_id: 'prj_0001', name: 'Shop' }] })).toBe('used by Shop');
    expect(usedBy({})).toBeNull();
  });
});

describe('settings view: secrets', () => {
  it('shows age, or time left when the secret expires', () => {
    expect(secretAge({ updated_at: iso(T - 12 * DAY), expires_at: null }, T)).toEqual({ text: '12 d ago', tone: 'neutral' });
    expect(secretAge({ updated_at: iso(T - 3_600_000), expires_at: null }, T).text).toBe('today');
    expect(secretAge({ updated_at: iso(T), expires_at: iso(T + 74 * DAY) }, T)).toEqual({ text: '74 d left', tone: 'neutral' });
    expect(secretAge({ updated_at: iso(T), expires_at: iso(T + 5 * DAY) }, T).tone).toBe('warn');
    expect(secretAge({ updated_at: iso(T), expires_at: iso(T - 1) }, T)).toEqual({ text: 'expired', tone: 'danger' });
  });

  it('names the kind and what uses the secret', () => {
    const used: SecretMeta['used_by'] = [
      { ref: 'vision', path: 'vision_endpoints[0].api_key_ref', label: 'Vision · local GPU' },
      { ref: 'vision2', path: 'vision_endpoints[1].api_key_ref', label: 'Vision · local GPU' },
    ];
    expect(secretUsage({ kind: 'api_key', used_by: used })).toBe('API key · used by Vision · local GPU');
    expect(secretUsage({ kind: 'token', used_by: [] })).toBe('Token · not used yet');
  });

  it('reads secret: refs only', () => {
    expect(secretNameOf('secret:GITHUB_TOKEN')).toBe('GITHUB_TOKEN');
    expect(secretNameOf('env:GITHUB_TOKEN')).toBeNull();
    expect(secretNameOf(null)).toBeNull();
  });
});

describe('settings view: vision test', () => {
  it('lists reachable, instruct, context and locate latency', () => {
    const base = { reachable: true, thinking_detected: false, context_tokens: 32_768, latency_ms: 1900 };
    const items = visionTestItems(base as Parameters<typeof visionTestItems>[0]);
    expect(items.map((i) => [i.label, i.ok])).toEqual([
      ['reachable', true],
      ['instruct', true],
      ['context 32768', true],
      ['locate 1.9 s', true],
    ]);
    const bad = visionTestItems({ ...base, thinking_detected: true, context_tokens: 8192, latency_ms: null } as never);
    expect(bad.map((i) => i.ok)).toEqual([true, false, false, false]);
  });
});

describe('settings view: host update', () => {
  const upd = (state: NonNullable<Host['update']>['state'], detail: string | null) =>
    hostUpdateLine(host({ update: { requested_at: '2026-01-01T00:00:00Z', requested_version: null, state, detail } }));
  it('shows a failed update with its reason, a running one as in progress, and nothing when none was asked for', () => {
    expect(upd('failed', 'pull access denied for roverqa/host')).toEqual({
      text: 'Update failed: pull access denied for roverqa/host',
      tone: 'danger',
    });
    expect(upd('pulling', null)).toEqual({ text: 'Update: pulling…', tone: 'info' });
    expect(upd('done', 'now 0.2.0')).toEqual({ text: 'Updated: now 0.2.0', tone: 'neutral' });
    expect(hostUpdateLine(host({ update: null }))).toBeNull();
  });
});

describe('settings view: hosts', () => {
  it('labels status, agents and load', () => {
    expect(hostBadge({ status: 'online', draining: false, agents_running: 2 })).toEqual({ label: 'Running', tone: 'accent' });
    expect(hostBadge({ status: 'online', draining: true, agents_running: 2 }).label).toBe('Draining');
    expect(hostBadge({ status: 'online', draining: false, agents_running: 0 }).label).toBe('Idle');
    expect(hostBadge({ status: 'pending', draining: false, agents_running: 0 }).label).toBe('Pending');
    expect(hostAgents(host({ status: 'online', agents_running: 4, max_agents: 6, doctor: null, draining: false }))).toBe('4 / 6 running');
    expect(hostAgents(host({ status: 'pending', max_agents: 3 }))).toBe('0 / 3 · waiting to join');
    const r = {
      cpu_count: 8,
      cpu_load_pct: 40.4,
      mem_total_mb: 16_384,
      mem_used_mb: 14_746,
      disk_total_mb: 100_000,
      disk_free_mb: 50_000,
      measured_at: iso(T),
    };
    expect(hostLoad(host({ resources: r }))).toMatchObject({ cpu: 40, ram: 90, bar: 90, tone: 'danger', text: 'CPU 40% · RAM 90%' });
    expect(hostLoad(host({ resources: null }))).toBeNull();
    expect(agentsThatFit(host({ resources: r }), 10)).toBe(4);
    expect(lastSeen(iso(T - 4 * 60_000), T)).toBe('4 min');
    expect(lastSeen(null, T)).toBe('—');
    expect(shortImage('registry.example.com/team/app:1.4')).toBe('app:1.4');
  });

  it('summarises hosts, slots, image and pending join tokens', () => {
    const hosts = [
      host({ id: 'hst_a', status: 'online', agents_running: 2, max_agents: 4, agent_image: 'r/app:1' }),
      host({ id: 'hst_b', status: 'degraded', agents_running: 0, max_agents: 2, agent_image: 'r/app:1' }),
      host({ id: 'hst_c', status: 'pending', max_agents: 3, agent_image: null, created_at: iso(T - 10 * 60_000) }),
      host({ id: 'hst_d', status: 'revoked', max_agents: 9 }),
    ];
    expect(hostsSummary(hosts, T)).toEqual({
      hosts: 3,
      slotsUsed: 2,
      slotsMax: 6,
      image: 'r/app:1',
      pending: 1,
      pendingExpiresIn: JOIN_TOKEN_TTL_MS - 10 * 60_000,
    });
    // Older controls omit join_expires_at: fall back to creation + TTL. A re-issued token's expiry wins.
    expect(joinTokenExpiry({ created_at: iso(T) })).toBe(T + JOIN_TOKEN_TTL_MS);
    expect(joinTokenExpiry({ created_at: iso(T), join_expires_at: null })).toBe(T + JOIN_TOKEN_TTL_MS);
    expect(joinTokenExpiry({ created_at: iso(T), join_expires_at: iso(T + 3 * JOIN_TOKEN_TTL_MS) })).toBe(T + 3 * JOIN_TOKEN_TTL_MS);
    expect(hostsSummary([host({ status: 'pending', created_at: iso(T - 2 * JOIN_TOKEN_TTL_MS) })], T).pendingExpiresIn).toBeNull();
  });

  it('lists the containers on a host with their job, and counts them as slots in use', () => {
    const slot = (over: Partial<NonNullable<Host['slots']>[number]>) => ({
      job_id: 'job_01JJOBAAAAAAAAAAAAAAAAAAAA',
      agent_id: 'agt_01JAGTAAAAAAAAAAAAAAAAAAAA',
      state: 'running' as const,
      container_id: '3f2a9c1d7e5b8a6f4c2d1e0f9a8b7c6d',
      started_at: iso(T - 90_000),
      project_id: 'prj_taskboard',
      run_id: 'run_01JRUNAAAAAAAAAAAAAAAAAAAA',
      kind: 'discovery' as const,
      persona_id: 'per_explorer',
      finding_id: null,
      label: 'Discovery',
      ...over,
    });
    const h = host({
      status: 'online',
      max_agents: 2,
      agents_running: 1,
      doctor: null,
      draining: false,
      slots: [
        slot({}),
        slot({
          job_id: 'job_01JJOBBBBBBBBBBBBBBBBBBBBB',
          state: 'stopping',
          kind: 'repro',
          finding_id: 'fnd_01JFNDAAAAAAAAAAAAAAAAAAAA',
          label: 'Verify: Saving a task twice duplicates it',
          container_id: null,
        }),
      ],
    });
    expect(hostSlotRows(h, T)).toEqual([
      {
        key: 'job_01JJOBAAAAAAAAAAAAAAAAAAAA',
        state: 'Running',
        tone: 'accent',
        kind: 'Discovery',
        label: 'Discovery',
        href: '/runs/run_01JRUNAAAAAAAAAAAAAAAAAAAA',
        container: '3f2a9c1d7e5b',
        age: 90_000,
      },
      {
        key: 'job_01JJOBBBBBBBBBBBBBBBBBBBBB',
        state: 'Finishing',
        tone: 'neutral',
        kind: 'Verification',
        label: 'Verify: Saving a task twice duplicates it',
        href: '/findings/fnd_01JFNDAAAAAAAAAAAAAAAAAAAA',
        container: 'not started yet',
        age: 90_000,
      },
    ]);
    // A finishing container still holds its slot.
    expect(hostAgents(h)).toBe('2 / 2 running');
    expect(hostsSummary([h], T).slotsUsed).toBe(2);
    // Older controls send no slots.
    expect(hostSlotRows(host({ slots: undefined }), T)).toEqual([]);
  });

  it('builds the connection checklist from the host', () => {
    const pending = connectionChecklist(host({ platform: 'docker', status: 'pending', docker: null, resources: null, doctor: null }));
    expect(pending.map((c) => c.state)).toEqual(['wait', 'todo', 'todo', 'todo']);
    const windows = connectionChecklist(host({ platform: 'windows-native', status: 'pending', resources: null, doctor: null }));
    expect(windows.map((c) => c.key)).toEqual(['connected', 'resources', 'doctor']);
  });
});

// ------------------------------------------------------------------ fixture adapter

function make() {
  let t = 0;
  const api = createFixtureApi(loadBundle(), { clock: () => t, speed: 1, tickMs: 60_000, hosts: loadHosts(), settings: loadSettings() });
  return { api, advance: (ms: number) => (t += ms) };
}

describe('fixture adapter: secrets and health', () => {
  it('stores a secret write-only and clears the brain warning on the next check', async () => {
    const { api } = make();
    const before = await api.call('getHealthSummary');
    expect(before.warn).toBe(1);
    const meta = await api.call('putSecret', {
      params: { name: 'CLAUDE_CODE_OAUTH_TOKEN' },
      body: {
        value: 'sk-ant-oat01-abcdefghijklmnop',
        kind: 'token',
      },
    });
    schemaOf('putSecret').parse(meta);
    expect(meta.hint).toBe('••••mnop');
    expect(JSON.stringify(meta)).not.toContain('abcdefghijklmnop');
    expect(meta.used_by.map((u) => u.path)).toContain('settings.brain.oauth_token_ref');
    const report = await api.call('runHealthChecks', { body: { check_id: null } });
    expect(report.checks.find((c) => c.kind === 'brain')?.status).toBe('ok');
    expect((await api.call('getHealthSummary')).status).toBe('ok');
  });

  it('refuses to delete a secret in use unless forced', async () => {
    const { api } = make();
    await expect(api.call('deleteSecret', { params: { name: 'GITHUB_TOKEN' }, query: { force: 'false' } })).rejects.toMatchObject({
      status: 409,
    });
    await api.call('deleteSecret', { params: { name: 'GITHUB_TOKEN' }, query: { force: 'true' } });
    expect((await api.call('listSecrets')).some((s) => s.name === 'GITHUB_TOKEN')).toBe(false);
  });
});

describe('fixture adapter: host enrollment', () => {
  it('returns the docker command with the join token, then enrolls on the replay clock', async () => {
    const { api, advance } = make();
    const e = await api.call('createHost', { body: { name: 'gpu-box-2', platform: 'docker', max_agents: 4, agent_image: null } });
    schemaOf('createHost').parse(e);
    expect(e.command).toContain(`ROVERQA_JOIN_TOKEN='${e.join_token.secret}'`);
    expect(e.command).toContain('/var/run/docker.sock');
    expect(e.host.status).toBe('pending');
    expect(e.host.join_expires_at).toBe(e.join_token.expires_at);
    const states = async () => connectionChecklist(await api.call('getHost', { params: { host_id: e.host.id } })).map((c) => c.state);
    expect(await states()).toEqual(['wait', 'todo', 'todo', 'todo']);
    advance(ENROLL_STEPS_MS.connected);
    expect((await states())[0]).toBe('ok');
    advance(ENROLL_STEPS_MS.doctor);
    expect(await states()).toEqual(['ok', 'ok', 'ok', 'ok']);
    const h = await api.call('getHost', { params: { host_id: e.host.id } });
    schemaOf('getHost').parse(h);
    expect(h.status).toBe('online');
    expect(h.join_expires_at).toBeNull();
  });

  it('caps Windows hosts at one agent', async () => {
    const { api } = make();
    const e = await api.call('createHost', { body: { name: 'win-1', platform: 'windows-native', max_agents: 3, agent_image: null } });
    expect(e.host.max_agents).toBe(1);
    await expect(api.call('updateHost', { params: { host_id: e.host.id }, body: { max_agents: 2 } })).rejects.toMatchObject({
      status: 400,
    });
  });
});
