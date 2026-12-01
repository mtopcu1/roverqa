// @vitest-environment happy-dom
// Settings › Agents & hosts › Slots kept for verification: the reserve, the verification burst and the engine-lead cap
// show the project's values, are bounded like control's ProjectConfig, and save together.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FixtureBundle, FixtureFiles } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Api } from '../src/data/api.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { HostsSection } from '../src/pages/settings/Hosts.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bundle = () =>
  FixtureBundle.parse(
    Object.fromEntries(
      Object.keys(FixtureFiles).map((k) => [
        k,
        JSON.parse(readFileSync(resolve(process.cwd(), `../shared/fixtures/taskboard/${k}.json`), 'utf8')),
      ]),
    ),
  );

let host: HTMLDivElement;
let root: Root;
let saved: unknown[];
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  saved = [];
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function render() {
  const fixture = createFixtureApi(bundle(), { speed: 1 });
  const api: Api = {
    ...fixture,
    call: ((op: string, args: { body?: unknown }) => {
      if (op === 'updateProject') saved.push(args.body);
      return fixture.call(op as never, args as never);
    }) as Api['call'],
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <MemoryRouter>
            <HostsSection />
          </MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 30 && !host.querySelector('[data-testid="reserve-form"] input'); i++)
    await act(async () => new Promise((r) => setTimeout(r, 10)));
}

const form = () => host.querySelector('[data-testid="reserve-form"]')!;
const field = (label: string) =>
  [...form().querySelectorAll('label.field')].find((l) => l.textContent?.startsWith(label))!.querySelector('input')!;

async function type(input: HTMLInputElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('Agents & hosts: verification settings', () => {
  it('shows the project’s values, bounded like control', async () => {
    await render();
    expect(field('Free slots discovery and missions leave alone').value).toBe('1');
    expect(field('Verification jobs in a row before waiting discovery').value).toBe('3');
    expect(field('Engine leads verified per run and screen').value).toBe('5');
    expect(field('Verification jobs in a row before waiting discovery').max).toBe('100');
    expect(field('Engine leads verified per run and screen').max).toBe('1000');
  });

  it('saves the three together', async () => {
    await render();
    await type(field('Verification jobs in a row before waiting discovery'), '0');
    await type(field('Engine leads verified per run and screen'), '2');
    const save = [...form().querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Save')!;
    await act(async () => save.click());
    expect(saved).toEqual([{ reserve_verification_slots: 1, verification_burst: 0, engine_lead_suspects_per_screen: 2 }]);
  });
});
