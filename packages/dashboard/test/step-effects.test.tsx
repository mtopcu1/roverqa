// @vitest-environment happy-dom
// Step viewer › what each act did: with an engine that offers session effects, the rows carry the effect, its
// confidence and the leads it raised, and the selected step shows its before and after frames with the regions
// outlined and the "What changed" card. Without one, the viewer shows what it showed before.

import type { Step } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useStepEffects } from '../src/components/effects/StepEffect.js';
import { StepDetail, StepList } from '../src/components/StepViewer.js';
import type { Api } from '../src/data/api.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { loadBundle, loadHosts } from './load.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bundle = loadBundle();
const SESSION = 'ses_run1a1';
// The act that raised the sample warning, on a screen it changed in place.
const LEAD_STEP = 'stp_run1a1x021';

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

/** The fixture API at the end of the replay (every step visible), optionally with the engine's views turned off. */
function fixtureApi(effects: boolean): Api {
  const api = createFixtureApi(bundle, { clock: () => Date.parse('2030-01-01T00:00:00Z'), hosts: loadHosts() });
  if (effects) return api;
  return {
    ...api,
    call: (async (op: string, args: never) =>
      op === 'listSessionEffects'
        ? { available: false, unavailable: 'not_offered', items: [] }
        : api.call(op as never, args)) as Api['call'],
  };
}

/** The step viewer as the pages use it: one effects query for the session, handed to the rows and the detail. */
function Viewer({ steps, stepId }: { steps: Step[]; stepId: string }) {
  const effects = useStepEffects(SESSION);
  const step = steps.find((s) => s.id === stepId) ?? null;
  return (
    <>
      <StepDetail step={step} subIndex={null} effect={effects.get(stepId)} />
      <StepList steps={steps} selectedId={stepId} subIndex={null} now={Date.now()} onSelect={() => {}} effects={effects} />
    </>
  );
}

async function render(api: Api, stepId: string) {
  const steps = (await api.call('listSessionSteps', { params: { session_id: SESSION }, query: { limit: 500 } })).items;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <MemoryRouter>
            <Viewer steps={steps} stepId={stepId} />
          </MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 20 && !host.querySelector('[data-testid=step-head]'); i++) await settle();
  for (let i = 0; i < 5; i++) await settle();
}

const q = (sel: string) => host.querySelector(sel);
const all = (sel: string) => [...host.querySelectorAll(sel)];

describe('Step viewer › act effects', () => {
  it('rows show what each act did with its confidence; a row with a lead links it into the Leads inbox', async () => {
    await render(fixtureApi(true), LEAD_STEP);
    expect(all('[data-testid=step-effect]').length).toBeGreaterThan(5);
    const row = q('.step-row.selected');
    expect(row?.querySelector('[data-testid=step-effect]')?.textContent).toMatch(/Changed .* in place/);
    expect(row?.querySelector('[data-testid=confidence]')?.textContent).toMatch(/\d+%/);
    const lead = row?.querySelector<HTMLAnchorElement>('[data-testid=step-lead]');
    expect(lead?.getAttribute('href')).toMatch(/^\/leads\?lead=/);
    // The lead link sits beside the row's button, not inside it.
    expect(lead?.closest('button')).toBeNull();
  });

  it('the selected step shows its before and after frames with the regions outlined', async () => {
    await render(fixtureApi(true), LEAD_STEP);
    const frames = q('[data-testid=effect-frames]');
    expect(frames?.querySelectorAll('img')).toHaveLength(2);
    const kinds = [...(frames?.querySelectorAll('[data-testid=region]') ?? [])].map((r) => r.getAttribute('data-kind'));
    expect(kinds).toEqual(expect.arrayContaining(['clicked', 'changed']));
    expect(frames?.querySelector('[data-testid=frame-before] [data-kind=clicked]')).not.toBeNull();
    expect(frames?.querySelector('.region-legend')?.textContent).toMatch(/Clicked.*Changed/);
  });

  it('"What changed" lists the effect records, the timings after the input and the elements involved', async () => {
    await render(fixtureApi(true), LEAD_STEP);
    const card = q('[data-testid=what-changed]');
    expect(card?.querySelector('[data-testid=effect-records]')?.textContent).toMatch(/Content changed/);
    expect(card?.querySelector('[data-testid=effect-timings]')?.textContent).toMatch(/Acted0 ms.*First reaction\+120 ms.*Settled\+380 ms/);
    expect(card?.querySelector('[data-testid=effect-elements]')?.textContent).toMatch(/acted on/);
    expect(card?.querySelector('[data-testid=step-lead]')).not.toBeNull();
  });

  it('without an engine that offers the view, the rows and the detail are as before', async () => {
    await render(fixtureApi(false), LEAD_STEP);
    expect(q('[data-testid=step-head]')).not.toBeNull();
    expect(q('[data-testid=shot-card]')).not.toBeNull();
    expect(all('[data-testid=step-effect]')).toHaveLength(0);
    expect(q('[data-testid=effect-frames]')).toBeNull();
    expect(q('[data-testid=what-changed]')).toBeNull();
  });
});
