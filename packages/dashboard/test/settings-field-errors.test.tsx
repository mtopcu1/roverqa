// @vitest-environment happy-dom
// Settings › Limits: a value control rejects (400 "validation failed" with field details) marks its input and says
// why in plain words; the summary names the fields as the form labels them, not by their API paths.
import { Timeouts, UsageCaps } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Api, ApiRequestError } from '../src/data/api.js';
import { ApiProvider } from '../src/data/hooks.js';
import { LimitsSection } from '../src/pages/settings/Limits.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const rejection = new ApiRequestError(400, 'bad_request', 'validation failed', [
  { path: 'usage_caps.pause_fleet_seven_day_pct', message: 'Too big: expected number to be <=100' },
  { path: 'usage_caps.run_max_vision_calls', message: 'Invalid input: expected int, received number' },
]);

const api = {
  mode: 'api',
  call: async (op: string) => {
    if (op === 'getSettings') return { usage_caps: UsageCaps.parse({}), timeouts: Timeouts.parse({}) };
    if (op === 'updateSettings') throw rejection;
    if (op === 'listUsageCapEvents') return { items: [], next_cursor: null };
    if (op === 'getHealthSummary') return { ok: 0, warn: 0, fail: 0 };
    return null;
  },
  blobUrl: () => '',
  subscribe: () => () => {},
  now: () => Date.now(),
} as unknown as Api;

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

const tick = () => act(async () => new Promise((r) => setTimeout(r, 10)));
const form = () => host.querySelector('[data-testid="caps-form"]')!;
const fields = (label: string) => [...form().querySelectorAll('label.field')].filter((l) => l.firstChild?.textContent === label);

async function render() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <MemoryRouter>
            <LimitsSection />
          </MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 20 && !host.querySelector('[data-testid="caps-form"]'); i++) await tick();
}

async function type(input: HTMLInputElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('Limits: rejected values', () => {
  it('caps the percentage fields at 100', async () => {
    await render();
    const pause = fields('Pause fleet at 7-day usage (%)')[0]!.querySelector('input')!;
    expect(pause.max).toBe('100');
    for (const l of fields('Claude 7-day points (%)')) expect(l.querySelector('input')!.max).toBe('100');
  });

  it('marks each rejected input, says why in plain words, and names the fields by their labels', async () => {
    await render();
    await type(fields('Vision calls')[0]!.querySelector('input')!, '3');
    const save = [...form().querySelectorAll('button')].find((b) => b.textContent === 'Save')!;
    await act(async () => save.click());
    for (let i = 0; i < 5; i++) await tick();

    const [perRun, perDay] = fields('Vision calls');
    expect(perRun!.querySelector('input')!.getAttribute('aria-invalid')).toBe('true');
    expect(perRun!.textContent).toContain('Must be a whole number');
    expect(perDay!.querySelector('input')!.getAttribute('aria-invalid')).toBeNull();
    const pause = fields('Pause fleet at 7-day usage (%)')[0]!;
    expect(pause.querySelector('input')!.getAttribute('aria-invalid')).toBe('true');
    expect(pause.textContent).toContain('At most 100');

    const alert = form().querySelector('[role="alert"]')!.textContent!;
    expect(alert).not.toMatch(/usage_caps\./);
    expect(alert).toMatch(/Pause fleet at 7-day usage \(%\)/);
    expect(alert).toMatch(/Vision calls per run/);
  });
});
