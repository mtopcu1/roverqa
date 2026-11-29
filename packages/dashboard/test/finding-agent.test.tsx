// @vitest-environment happy-dom
// The findings list and the overview name the agent that reported each finding from the list itself
// (`FindingSummary.reported_by`): no step or job lookups per finding.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FixtureBundle, FixtureFiles, type OperationId } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Api } from '../src/data/api.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { FindingsPage } from '../src/pages/Findings.js';
import { Overview } from '../src/pages/Overview.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bundle = FixtureBundle.parse(
  Object.fromEntries(
    Object.keys(FixtureFiles).map((k) => [
      k,
      JSON.parse(readFileSync(resolve(process.cwd(), `../shared/fixtures/taskboard/${k}.json`), 'utf8')),
    ]),
  ),
);

/** The fixture API, recording every getStep and getJob id it is asked for. */
function countingApi() {
  const inner = createFixtureApi(bundle, { speed: 1 });
  const steps: string[] = [];
  const jobs: string[] = [];
  const api: Api = {
    ...inner,
    call: ((op: OperationId, args: { params?: { step_id?: string; job_id?: string } }, ...rest: unknown[]) => {
      if (op === 'getStep' && args.params?.step_id) steps.push(args.params.step_id);
      if (op === 'getJob' && args.params?.job_id) jobs.push(args.params.job_id);
      return (inner.call as (...a: unknown[]) => unknown)(op, args, ...rest);
    }) as Api['call'],
  };
  return { api, steps, jobs };
}

/** Lookups made to name a finding's agent: steps and jobs of findings other than the open one (whose detail shows its step). */
function perFinding(steps: string[], jobs: string[], open: string | null = null) {
  const others = bundle.findings.filter((f) => f.id !== open);
  const stepIds = new Set(others.map((f) => f.reported_step_id));
  const jobIds = new Set(bundle.steps.filter((s) => stepIds.has(s.id)).map((s) => s.job_id));
  // Agent cards load each busy agent's current job; those are not per finding.
  for (const a of bundle.agents) if (a.current_job_id) jobIds.delete(a.current_job_id);
  return steps.filter((id) => stepIds.has(id)).length + jobs.filter((id) => jobIds.has(id)).length;
}

/** The agent that reported a finding, worked out from the dataset (step → job → agent). */
function agentName(stepId: string): string | undefined {
  const job = bundle.jobs.find((j) => j.id === bundle.steps.find((s) => s.id === stepId)?.job_id);
  return bundle.agents.find((a) => a.id === job?.agent_id)?.name;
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

async function until(done: () => boolean, what: string) {
  for (let i = 0; i < 300 && !done(); i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
  if (!done()) throw new Error(`timed out waiting for ${what}`);
  for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
}

async function render(api: Api, path: string, routes: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <MemoryRouter initialEntries={[path]}>
            <Routes>{routes}</Routes>
          </MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
}

const named = bundle.findings.filter((f) => agentName(f.reported_step_id));

describe('reporting agent', () => {
  it('the fixture list carries it', async () => {
    const { api } = countingApi();
    const page = await api.call('listFindings', { params: { project_id: 'prj_taskboard' } });
    for (const f of page.items) expect(f.reported_by?.name).toBe(agentName(f.reported_step_id));
    expect(named.length).toBeGreaterThan(0);
  });

  it('the findings list shows it without a step or job request per finding', async () => {
    const { api, steps, jobs } = countingApi();
    await render(api, '/findings', <Route path="/findings" element={<FindingsPage />} />);
    const text = () => host.querySelector('.finding-row')?.parentElement?.textContent ?? '';
    await until(() => named.some((f) => text().includes(agentName(f.reported_step_id)!)), 'an agent name in the list');
    const open = host.querySelector('.finding-row.selected')?.getAttribute('href')?.split('?')[0]?.split('/').pop() ?? null;
    expect(perFinding(steps, jobs, open)).toBe(0);
  });

  it('the overview shows it without a step or job request per finding', async () => {
    const { api, steps, jobs } = countingApi();
    await render(api, '/', <Route path="/" element={<Overview />} />);
    await until(() => named.some((f) => host.textContent?.includes(agentName(f.reported_step_id)!)), 'an agent name');
    expect(perFinding(steps, jobs)).toBe(0);
  });
});
