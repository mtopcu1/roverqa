// @vitest-environment happy-dom
// Live feed › Pause / Stop: the buttons say what happened. An offline agent gets the pause when it reconnects, a
// stop with no job does nothing, and a refused command shows control's error.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Api, ApiRequestError } from '../src/data/api.js';
import { ApiProvider } from '../src/data/hooks.js';
import { LiveFeed } from '../src/pages/LiveFeed.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const offlineAgent = {
  id: 'agt_x0000001',
  name: 'rover-1',
  platform: 'linux-container',
  version: '0.1.0',
  status: 'offline',
  current_job_id: null,
  last_heartbeat_at: null,
  created_at: '2026-11-26T00:00:00Z',
};

/** Only what the page reads, plus a scripted answer for commandAgent. */
function stubApi(command: (cmd: string) => Promise<unknown>): Api {
  return {
    mode: 'fixture',
    call: async (op: string, args: { body?: { command: string } }) => {
      if (op === 'listProjects') return [{ id: 'prj_x0000001', name: 'Sample' }];
      if (op === 'listAgents') return [offlineAgent];
      if (op === 'getPipeline') return { findings: [] };
      if (op === 'commandAgent') return command(args.body!.command);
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
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label)!;
const outcome = () => host.querySelector('[data-testid="agent-command-result"]')?.textContent ?? '';

async function click(api: Api, label: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <MemoryRouter initialEntries={['/?agent=agt_x0000001']}>
            <LiveFeed />
          </MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 20 && button(label)?.disabled !== false; i++) await settle();
  expect(button(label).disabled).toBe(false);
  await act(async () => button(label).click());
  for (let i = 0; i < 5; i++) await settle();
}

describe('Live feed › agent controls', () => {
  it('says a pause for an offline agent waits for it to reconnect', async () => {
    await click(
      stubApi(async () => ({ queued: true })),
      'Pause agent',
    );
    expect(outcome()).toMatch(/rover-1 is offline/);
    expect(outcome()).toMatch(/reconnects/);
  });

  it('says there was nothing to stop when the agent has no job', async () => {
    await click(
      stubApi(async () => ({ queued: false })),
      'Stop agent',
    );
    expect(outcome()).toMatch(/no job to stop/);
  });

  it('shows the error when control refuses the command', async () => {
    await click(
      stubApi(async () => {
        throw new ApiRequestError(404, 'not_found', 'agent agt_x0000001 not found');
      }),
      'Pause agent',
    );
    expect(outcome()).toMatch(/not found/);
  });
});
