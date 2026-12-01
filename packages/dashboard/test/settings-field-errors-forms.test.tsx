// @vitest-environment happy-dom
// Settings forms other than Limits: a value control rejects (400 "validation failed" with field details) marks its
// input, and the error summary names fields by their labels, never by snake_case API paths.
import { EmbedderConfig, RECOMMENDED_VISION_CONTEXT_TOKENS, type VisionEndpoint } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Api, ApiRequestError, type FieldError } from '../src/data/api.js';
import { ApiProvider } from '../src/data/hooks.js';
import { DataSection } from '../src/pages/settings/Data.js';
import { VisionEndpointCard } from '../src/pages/settings/Vision.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENDPOINT: VisionEndpoint = {
  id: 'vep_main',
  name: 'Main',
  base_url: 'http://localhost:8000/v1',
  api_key_ref: 'secret:VISION_API_KEY',
  model: 'some-vl-model',
  family: 'qwen3-vl',
  max_context_tokens: RECOMMENDED_VISION_CONTEXT_TOKENS,
  max_image: { width: 1920, height: 1080 },
  max_concurrent_agents: 2,
  thinking: 'disabled',
  fallback_endpoint_id: null,
  request_timeout_ms: 180_000,
  keep_warm: true,
  min_balance_usd: 1,
};

function stubApi(rejected: FieldError[]): Api {
  return {
    mode: 'api',
    call: async (op: string) => {
      if (op === 'getSettings') return { vision_endpoints: [ENDPOINT], embedder: EmbedderConfig.parse({}) };
      if (op === 'updateSettings') throw new ApiRequestError(400, 'bad_request', 'validation failed', rejected);
      if (op === 'listSecrets') return [];
      if (op === 'getHealthChecks') return { checks: [] };
      if (op === 'getHealthSummary') return { ok: 0, warn: 0, fail: 0 };
      throw new ApiRequestError(404, 'not_found', 'not here');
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

const tick = () => act(async () => new Promise((r) => setTimeout(r, 10)));

async function render(api: Api, ui: ReactNode, ready: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <MemoryRouter>{ui}</MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 30 && !host.querySelector(ready); i++) await tick();
}

const field = (label: string) => [...host.querySelectorAll('.field')].find((l) => l.firstChild?.textContent === label)!;

async function type(input: HTMLInputElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function save(scope: Element) {
  const button = [...scope.querySelectorAll('button')].find((b) => b.textContent === 'Save')!;
  await act(async () => button.click());
  for (let i = 0; i < 5; i++) await tick();
}

const SNAKE_PATH = /\b[a-z0-9]+(?:_[a-z0-9]+)+\b|\w+\.\d+\./;

describe('rejected values in other settings forms', () => {
  it('Vision: marks the rejected input and names fields without API paths', async () => {
    const api = stubApi([
      { path: 'vision_endpoints.0.base_url', message: 'Invalid URL' },
      { path: 'vision_endpoints.0.request_timeout_ms', message: 'Too small: expected number to be >=1000' },
    ]);
    await render(api, <VisionEndpointCard endpointId="vep_main" />, '[data-testid="vision-endpoint"] input');
    await type(field('Base URL').querySelector('input')!, 'not a url');
    await save(host.querySelector('[data-testid="vision-endpoint"]')!);

    const base = field('Base URL');
    expect(base.querySelector('input')!.getAttribute('aria-invalid')).toBe('true');
    expect(base.textContent).toContain('Invalid URL');
    expect(field('Model').querySelector('input')!.getAttribute('aria-invalid')).toBeNull();
    const alert = host.querySelector('[role="alert"]')!.textContent!;
    expect(alert).toMatch(/Base URL: Invalid URL/);
    expect(alert).toMatch(/Request timeout ms: At least 1000/);
    expect(alert).not.toMatch(SNAKE_PATH);
  });

  it('Data: marks the rejected embedder input and names it by its label', async () => {
    const api = stubApi([{ path: 'embedder.grey_zone_candidates', message: 'Too big: expected number to be <=10' }]);
    await render(api, <DataSection />, '[data-testid="embedder-form"] input[type="number"]');
    const form = host.querySelector('[data-testid="embedder-form"]')!;
    await type(field('Dimensions').querySelector('input')!, '512');
    await save(form);

    expect(field('Grey-zone candidates').querySelector('input')!.getAttribute('aria-invalid')).toBe('true');
    const alert = form.querySelector('[role="alert"]')!.textContent!;
    expect(alert).toMatch(/Grey-zone candidates: At most 10/);
    expect(alert).not.toMatch(SNAKE_PATH);
  });
});
