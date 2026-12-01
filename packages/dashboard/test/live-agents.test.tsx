// @vitest-environment happy-dom
// Live feed › only live agents: offline and finished single-use agents are not on the feed; a link to one says it isn't
// live and points at its session in the player (Runs). "Watch" goes live only while the job's session is open on a
// live agent, else to the player.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Api } from '../src/data/api.js';
import { isLiveAgent, watchTarget } from '../src/data/derive.js';
import { ApiProvider } from '../src/data/hooks.js';
import { LiveFeed } from '../src/pages/LiveFeed.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const agent = (id: string, name: string, status: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  platform: 'linux-container',
  version: '0.1.0',
  status,
  current_job_id: null,
  last_heartbeat_at: '2026-12-01T10:00:00Z',
  created_at: '2026-11-26T00:00:00Z',
  ...extra,
});

const AGENTS = [
  agent('agt_live0001', 'rover-live', 'busy', { current_job_id: 'job_live0001' }),
  agent('agt_idle0001', 'rover-idle', 'online'),
  agent('agt_off00001', 'rover-offline', 'offline', { current_job_id: 'job_off00001' }),
  agent('agt_done0001', 'rover-finished', 'offline', { finished_at: '2026-12-01T09:00:00Z' }),
];

const session = (id: string, job: string, agentId: string, ended: string | null) => ({
  id,
  job_id: job,
  agent_id: agentId,
  index: 1,
  started_at: '2026-12-01T08:00:00Z',
  ended_at: ended,
});

function stubApi(): Api {
  return {
    mode: 'fixture',
    call: async (op: string, args: { params?: { job_id?: string } }) => {
      if (op === 'listProjects') return [{ id: 'prj_x0000001', name: 'Sample' }];
      if (op === 'listAgents') return AGENTS;
      if (op === 'getPipeline') return { findings: [], jobs: [] };
      if (op === 'getJob') return { id: args.params?.job_id, kind: 'explore', mode: 'discovery' };
      if (op === 'listJobSessions') {
        const job = args.params?.job_id;
        return job === 'job_off00001'
          ? [session('ses_off00001', job, 'agt_off00001', null)]
          : [session('ses_live0001', job ?? '', 'agt_live0001', null)];
      }
      return [];
    },
    blobUrl: () => '',
    subscribe: () => () => {},
    now: () => Date.now(),
  } as unknown as Api;
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 10)));

async function open(url: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={stubApi()}>
          <MemoryRouter initialEntries={[url]}>
            <LiveFeed />
          </MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 20 && !host.querySelector('.chips button'); i++) await settle();
  for (let i = 0; i < 5; i++) await settle();
}

const chipNames = () => [...host.querySelectorAll('.chips button')].map((b) => b.textContent ?? '');

describe('Live feed › only live agents', () => {
  it('lists busy and online agents, not offline or finished ones, and no "+N offline" toggle', async () => {
    await open('/');
    const chips = chipNames();
    expect(chips.some((c) => c.startsWith('rover-live'))).toBe(true);
    expect(chips.some((c) => c.startsWith('rover-idle'))).toBe(true);
    expect(chips.join(' ')).not.toMatch(/rover-offline|rover-finished|offline/);
  });

  it('a link to an offline agent says it is not live and opens its session in the player', async () => {
    await open('/?agent=agt_off00001');
    const note = host.querySelector('[data-testid="agent-not-live"]');
    expect(note?.textContent).toMatch(/rover-offline isn't live/);
    expect(note?.querySelector('a')?.getAttribute('href')).toBe('/runs?session=ses_off00001');
    expect(chipNames().join(' ')).not.toMatch(/rover-offline/);
  });

  it('a link to a finished agent points at Runs, and offers no Pause or Stop', async () => {
    await open('/?agent=agt_done0001');
    const note = host.querySelector('[data-testid="agent-not-live"]');
    expect(note?.querySelector('a')?.getAttribute('href')).toBe('/runs');
    const labels = [...host.querySelectorAll('button')].map((b) => b.textContent);
    expect(labels).not.toContain('Stop agent');
  });
});

describe('isLiveAgent and watchTarget', () => {
  const live = { id: 'agt_a', status: 'busy' as const, finished_at: null };
  const open1 = { id: 'ses_a', index: 1, ended_at: null };
  const over = { id: 'ses_b', index: 2, ended_at: '2026-12-01T10:00:00Z' };

  it('live: connected now and not finished', () => {
    expect(isLiveAgent({ status: 'online', finished_at: null })).toBe(true);
    expect(isLiveAgent({ status: 'paused' })).toBe(true);
    expect(isLiveAgent({ status: 'offline', finished_at: null })).toBe(false);
    expect(isLiveAgent({ status: 'busy', finished_at: '2026-12-01T10:00:00Z' })).toBe(false);
  });

  it('watch goes live while the newest session is open on a live agent', () => {
    expect(watchTarget(live, [open1])).toEqual({ to: '/live?agent=agt_a', live: true });
    expect(watchTarget(live, [])).toEqual({ to: '/live?agent=agt_a', live: true });
  });

  it('watch opens the player once the session is over or the agent is gone', () => {
    expect(watchTarget(live, [open1, over])).toEqual({ to: '/runs?session=ses_b', live: false });
    expect(watchTarget({ ...live, status: 'offline' }, [open1])).toEqual({ to: '/runs?session=ses_a', live: false });
    expect(watchTarget(undefined, [])).toBeNull();
  });
});
