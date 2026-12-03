// @vitest-environment happy-dom
// The checks of a finding on the finding detail, as rendered: a banner per check with the verdict and what it means,
// the state and the waiting line of a check without a verdict, the strategies in order, the attempts as rows, the
// note on checks from before, and nothing at all for a finding with no check.
import { FindingVerification } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { routes } from '../src/App.js';
import { VerdictBanners, VerificationDetails } from '../src/components/findings/VerificationReport.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { loadBundle } from './load.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

const $$ = (sel: string) => [...host.querySelectorAll(sel)];
const text = (sel: string) => $$(sel).map((e) => e.textContent);
const cells = (tr: Element) => [...tr.children].map((c) => c.textContent);

async function openFinding(id: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter(routes, { initialEntries: [`/findings/${id}`] });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={createFixtureApi(loadBundle(), { speed: 0, queueDemo: false })}>
          <RouterProvider router={router} />
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 15; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
}

const T = '2026-12-01T10:00:00.000Z';
async function show(check: Record<string, unknown>, over: Record<string, unknown> = {}) {
  const v = FindingVerification.parse({
    finding_id: 'fnd_t0000001',
    read_only: false,
    checks: [
      { lead_id: 'lead:1', state: 'requested', waiting: null, strategies: [], verdict: null, requested_at: T, updated_at: T, ...check },
    ],
    ...over,
  });
  await act(async () => {
    root.render(
      <>
        <VerdictBanners verification={v} issue={null} />
        <VerificationDetails verification={v} />
      </>,
    );
  });
}

describe('the checks of a finding, on its page', () => {
  it('a reproduced finding leads with the verdict and its meaning, then the strategies in order and an attempt per row', async () => {
    await openFinding('fnd_tb0002');
    const banners = $$('[data-testid="verdict-banner"]');
    expect(banners.map((b) => [b.getAttribute('data-verdict'), b.getAttribute('data-state')])).toEqual([['reproduced', 'judged']]);
    expect(banners[0]?.textContent).toContain('Reproduced');
    expect(banners[0]?.textContent).toContain('Check of lead led_run1a1x041');
    expect(text('[data-testid="verdict-meaning"]')).toEqual(['The check showed the problem again.']);
    expect(text('[data-testid="verify-strategy"]')).toEqual(['1Shortened path from what Rover learned', '2Shortest visible path']);
    const attempts = $$('[data-testid="verify-attempt"]').map(cells);
    expect(attempts).toHaveLength(4);
    expect(attempts[0]).toEqual([
      'Shortened path from what Rover learned',
      'Unknownthe replay did not reach the place where it was seen (the label filter menu was not found)',
      'none',
    ]);
    expect(attempts[1]?.[0]).toBe('Shortest visible path');
    expect(attempts[1]?.[1]).toMatch(/^Violatedsymptom seen: /);
    expect(attempts[1]?.[2]).toBe('86%');
    // The banner comes before the steps, the rows after them.
    const all = $$('[data-testid="finding-detail"] *');
    const at = (sel: string) => all.findIndex((x) => x.matches(sel));
    expect(at('h2')).toBeLessThan(at('[data-testid="verdict-banner"]'));
    expect(at('[data-testid="verdict-banner"]')).toBeLessThan(at('[data-testid="verification-report"]'));
    expect($$('[data-testid="verification-from-before"]')).toHaveLength(0);
  });

  it('a filed finding links its issue from the first banner', async () => {
    await openFinding('fnd_tb0001');
    const link = $$('[data-testid="verdict-issue-link"]');
    expect(link).toHaveLength(1);
    expect(link[0]?.textContent).toMatch(/^Issue #42/);
    expect(text('[data-testid="verify-strategy"]')).toHaveLength(3);
    expect($$('[data-testid="verify-attempt"]').map((tr) => cells(tr)[1])).toEqual([
      'Clear',
      'Clear',
      expect.stringMatching(/^Violated/),
      expect.stringMatching(/^Violated/),
      'Clear',
    ]);
  });

  it('two checks of one lead are two banners, oldest first: could not check with its reason, then flaky', async () => {
    await openFinding('fnd_tb0004');
    expect($$('[data-testid="verdict-banner"]').map((b) => b.getAttribute('data-verdict'))).toEqual(['could_not_check', 'flaky']);
    expect(text('[data-testid="verdict-meaning"]')).toEqual([
      'The check could not say whether the problem is there: the vision service is out of budget.',
      'Some attempts showed the problem and others did not.',
    ]);
    expect($$('[data-testid="verify-check"]')).toHaveLength(2);
    expect($$('[data-testid="verify-attempt"]').map((tr) => cells(tr)[1])).toEqual([
      'Unknownthe vision service is out of budget',
      'Clear',
      expect.stringMatching(/^Violated/),
      'Unknownthe app was not healthy (the app did not answer after a minute idle)',
    ]);
  });

  it('a finding still being checked says where the check is, with its strategy and no attempts', async () => {
    await openFinding('fnd_tb0003');
    const [banner] = $$('[data-testid="verdict-banner"]');
    expect(banner?.getAttribute('data-state')).toBe('running');
    expect(banner?.hasAttribute('data-verdict')).toBe(false);
    expect(banner?.textContent).toContain('Running');
    expect(text('[data-testid="verdict-meaning"]')).toEqual(['A plan is being replayed.']);
    expect(text('[data-testid="verify-strategy"]')).toEqual(['1Shortened path from what Rover learned']);
    expect($$('[data-testid="verify-attempts"]')).toHaveLength(0);
  });

  it('checks from before carry a note that they are kept read only', async () => {
    await openFinding('fnd_tb0006');
    const [note] = text('[data-testid="verification-from-before"]');
    expect(note).toMatch(/^From before\./);
    expect(note).toMatch(/kept read only/);
    expect($$('[data-testid="verdict-banner"]')).toHaveLength(1);
  });

  it('a finding with no checked lead shows nothing of it', async () => {
    await openFinding('fnd_tb0005');
    expect($$('[data-testid="finding-detail"]')).toHaveLength(1);
    for (const id of ['verdict-banner', 'verification-report', 'verification-from-before'])
      expect($$(`[data-testid="${id}"]`), id).toHaveLength(0);
  });
});

describe('a check, as sent', () => {
  it('a check that waits for its checker says why, in plain words', async () => {
    await show({ waiting: { known: false, reason: 'infra', infra: { service: 'engine', kind: 'outage' } } });
    expect(text('[data-testid="verdict-meaning"]')).toEqual(['Asked of the checker. No plan is being replayed yet.']);
    expect(text('[data-testid="check-waiting"]')).toEqual(['Waiting for the checker: the engine service was down']);
    // Nothing planned and nothing tried: no rows under the banner.
    expect($$('[data-testid="verification-report"]')).toHaveLength(0);
  });

  it('a stopped check says it ended without a verdict; a check that does not wait has no waiting line', async () => {
    await show({ state: 'stopped', strategies: ['full_path'] });
    expect(text('[data-testid="verdict-meaning"]')).toEqual([
      'Ended without a verdict: the lead was held back, dismissed or closed meanwhile.',
    ]);
    expect($$('[data-testid="check-waiting"]')).toHaveLength(0);
    expect(text('[data-testid="verify-strategy"]')).toEqual(['1Full recorded path']);
  });

  it('read only with no check shows nothing, not even the note', async () => {
    const v = FindingVerification.parse({ finding_id: 'fnd_t0000001', read_only: true, checks: [] });
    await act(async () => {
      root.render(
        <>
          <VerdictBanners verification={v} issue={null} />
          <VerificationDetails verification={v} />
        </>,
      );
    });
    expect(host.innerHTML).toBe('');
  });
});
