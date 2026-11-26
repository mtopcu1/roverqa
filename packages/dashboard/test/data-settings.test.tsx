// @vitest-environment happy-dom
// Settings › Data & retention: the embedder inputs are bounded like control's EmbedderConfig, so a value control
// would reject (400 "validation failed") can't be entered.
import { EmbedderConfig } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Api } from '../src/data/api.js';
import { ApiProvider } from '../src/data/hooks.js';
import { DataSection } from '../src/pages/settings/Data.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Only what the page reads: the settings' embedder and the health checks. */
const api = {
  mode: 'fixture',
  call: async (op: string) => (op === 'getSettings' ? { embedder: EmbedderConfig.parse({}) } : { checks: [] }),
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

async function render() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <MemoryRouter>
            <DataSection />
          </MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 20 && !host.querySelector('[data-testid="embedder-form"] input[type="number"]'); i++)
    await act(async () => new Promise((r) => setTimeout(r, 10)));
}

const field = (label: string) =>
  [...host.querySelectorAll('label.field')].find((l) => l.textContent?.startsWith(label))!.querySelector('input')!;

async function type(input: HTMLInputElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const maxOf = (key: keyof typeof EmbedderConfig.shape) =>
  (EmbedderConfig.shape[key] as unknown as { _def: { innerType: { maxValue: number | null } } })._def.innerType.maxValue;

describe('Data & retention: embedder inputs are bounded', () => {
  it.each([
    ['Same screen above', 'match_threshold', '1.5'],
    ['Grey zone from', 'grey_zone_floor', '2'],
    ['Grey-zone candidates', 'grey_zone_candidates', '50'],
    ['Same flow above', 'flow_intent_threshold', '7'],
  ] as const)('%s stays at most control’s limit', async (label, key, tooBig) => {
    await render();
    const input = field(label);
    expect(Number(input.max)).toBe(maxOf(key));
    await type(input, tooBig);
    expect(Number(field(label).value)).toBe(maxOf(key));
  });
});
