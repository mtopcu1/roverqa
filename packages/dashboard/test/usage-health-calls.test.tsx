// @vitest-environment happy-dom
// Usage shows the paid calls control's health checks made (USAGE-HC). Control records them with no project, so the
// project's own summary never counts them: the page reads them from the summary over all projects.
import type { UsageSummary } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Api } from '../src/data/api.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { Usage } from '../src/pages/Usage.js';
import { loadBundle } from './load.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The sample, where the summary over all projects counts `calls` health-check calls in its first two buckets. */
function withHealthCalls(calls: [number, number]): { api: Api; asked: (string | undefined)[] } {
  const base = createFixtureApi(loadBundle(), { speed: 1 });
  const asked: (string | undefined)[] = [];
  const call = (async (op: string, args: { query?: { project_id?: string } }) => {
    const res = await base.call(op as never, args as never);
    if (op !== 'getUsageSummary') return res;
    asked.push(args.query?.project_id);
    if (args.query?.project_id) return res;
    const s = res as UsageSummary;
    return { ...s, buckets: s.buckets.map((b, i) => ({ ...b, health_calls: calls[i] ?? 0 })) };
  }) as Api['call'];
  return { api: { ...base, call }, asked };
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

async function render(api: Api) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <MemoryRouter>
            <Usage />
          </MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 12; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
}

const healthLine = () => host.querySelector('[data-testid="usage-health-calls"]')?.textContent ?? '';

describe('Usage: paid health-check calls', () => {
  it('shows them next to the job calls, counted over all projects', async () => {
    const { api, asked } = withHealthCalls([7, 5]);
    await render(api);
    expect(asked).toContain(undefined);
    expect(healthLine()).toMatch(/Health checks: 12 paid calls/);
    expect(host.querySelector('[data-testid="chart-share"]')?.contains(host.querySelector('[data-testid="usage-health-calls"]'))).toBe(
      true,
    );
  });

  it('says so when there were none', async () => {
    await render(withHealthCalls([0, 0]).api);
    expect(healthLine()).toMatch(/Health checks: no paid calls/);
  });
});
