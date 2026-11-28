// @vitest-environment happy-dom
// Settings › Account: the password form sends current + new only when the new one is long enough and repeated, and
// "Sign out all sessions" asks first, then calls logoutAll and re-checks who is signed in.
import { MIN_ADMIN_PASSWORD_LENGTH } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Api } from '../src/data/api.js';
import { ApiProvider } from '../src/data/hooks.js';
import { AccountSection } from '../src/pages/settings/Account.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let calls: { op: string; args: unknown }[];
const api = {
  mode: 'fixture',
  call: async (op: string, args: unknown) => {
    calls.push({ op, args });
    if (op === 'logoutAll') return { ok: true, signed_out: 2 };
    if (op === 'getHealthSummary') return { ok: 0, warn: 0, fail: 0 };
    return { ok: true };
  },
  blobUrl: () => '',
  subscribe: () => () => {},
  now: () => Date.now(),
} as unknown as Api;

let host: HTMLDivElement;
let root: Root;
let qc: QueryClient;
beforeEach(async () => {
  calls = [];
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <MemoryRouter>
            <AccountSection />
          </MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const field = (label: string) =>
  [...host.querySelectorAll('label.field')].find((l) => l.textContent?.startsWith(label))!.querySelector('input')!;
const button = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith(text)) as HTMLButtonElement;

async function type(input: HTMLInputElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const click = (b: HTMLButtonElement) => act(async () => b.click());
const ops = () => calls.map((c) => c.op).filter((o) => o === 'changePassword' || o === 'logoutAll');

describe('Settings › Account', () => {
  it('changes the password only with a long enough, repeated new password', async () => {
    const short = 'x'.repeat(MIN_ADMIN_PASSWORD_LENGTH - 1);
    const good = 'y'.repeat(MIN_ADMIN_PASSWORD_LENGTH);
    await type(field('Current password'), 'old-password');
    await type(field('New password'), short);
    await type(field('Repeat new password'), short);
    expect(host.textContent).toContain(`At least ${MIN_ADMIN_PASSWORD_LENGTH} characters`);
    expect(button('Change password').disabled).toBe(true);
    await type(field('New password'), good);
    expect(host.textContent).toContain("Doesn't match");
    expect(button('Change password').disabled).toBe(true);
    await type(field('Repeat new password'), good);
    expect(button('Change password').disabled).toBe(false);
    await click(button('Change password'));
    expect(calls.find((c) => c.op === 'changePassword')?.args).toEqual({ body: { current_password: 'old-password', new_password: good } });
    expect(host.textContent).toContain('other sessions signed out');
    expect(field('Current password').value).toBe(''); // the form forgets the passwords
  });

  it('signs out all sessions after a confirmation, then re-checks the login', async () => {
    await click(button('Sign out all sessions'));
    expect(ops()).toEqual([]);
    await click(button('Sign out everywhere'));
    expect(ops()).toContain('logoutAll');
    expect(qc.getQueryState(['getMe', {}])).toBeUndefined(); // nothing cached: AuthGate refetches and shows sign-in
  });
});
