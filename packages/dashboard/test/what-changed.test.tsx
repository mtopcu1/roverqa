// @vitest-environment happy-dom
// What the rebuild changed, on the pages: a verdict of could not check with its reason in plain words, warnings and
// other held leads, where else a lead was seen, the checker of a run, why a job was blocked, the unhealthy instances of
// an app, and the assigned targets an agent skipped, by reason.
import { type HealthCheck, UNKNOWN_REASONS, type Unknown } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { routes } from '../src/App.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import {
  assignmentsLine,
  blockedLine,
  checkerLabel,
  checkerSuffix,
  checkLine,
  closedLine,
  gateLine,
  unknownWords,
} from '../src/data/unknown-words.js';
import { HealthRow } from '../src/pages/settings/Health.js';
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
const settle = async (n = 12) => {
  for (let i = 0; i < n; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
};
async function renderApp(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={createFixtureApi(loadBundle(), { speed: 0, queueDemo: false })}>
          <RouterProvider router={router} />
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  await settle();
}
const $$ = (sel: string) => [...host.querySelectorAll(sel)];
const text = (sel: string) => $$(sel).map((e) => e.textContent);
const u = (reason: Unknown['reason'], over: Partial<Unknown> = {}): Unknown => ({ known: false, reason, ...over });

describe('leads as sent', () => {
  it('a verdict of could not check is shown with its reason in plain words', async () => {
    await renderApp('/leads?view=sent');
    expect(text('[data-testid="sent-lead-check"]')).toEqual([
      'Could not check: the replay did not reach the place where it was seen (the task list was empty on the replay)',
    ]);
    // The lead is open again, not reproduced and not dropped.
    expect($$('[data-testid="sent-lead"][data-status="open"] [data-testid="sent-lead-check"]')).toHaveLength(1);
  });

  it('a warning says "Not sure this is clickable"; a lead held back for another reason says the reason as sent', async () => {
    await renderApp('/leads?view=sent');
    expect(text('[data-testid="sent-lead-gate"]')).toEqual([
      'Held back by the checker: confidence under the limit of the expectation',
      'Not sure this is clickable',
    ]);
    expect(gateLine({ held: false, reason: null })).toBeNull();
  });

  it('a lead lists where else it was seen, and a closed lead says why', async () => {
    await renderApp('/leads?view=sent');
    const [seen] = $$('[data-testid="sent-lead-sightings"]');
    expect(seen?.querySelector('summary')?.textContent).toBe('Seen again 2 times');
    expect([...(seen?.querySelectorAll('li') ?? [])].map((li) => li.textContent)).toEqual([
      'input inp_FIXTURE4B · state st:tasks:dialog-open',
      'input inp_FIXTURE4C · state st:tasks:list',
    ]);
    expect(text('[data-testid="sent-lead-closed"]')).toEqual(['Closed: the project was rebuilt']);
    expect(closedLine({ status: 'closed', status_reason: 'app_unhealthy' })).toBe('Closed: the app was not healthy when it was seen');
    expect(closedLine({ status: 'dismissed', status_reason: 'by a person' })).toBe('Dismissed: by a person');
    expect(closedLine({ status: 'open', status_reason: 'diverged' })).toBeNull();
  });

  it('the inbox stays the first view, and the chips switch between the two', async () => {
    await renderApp('/leads');
    expect($$('[data-testid="sent-leads"]')).toHaveLength(0);
    expect(text('[data-testid="view-chips"] button[aria-pressed="true"]')).toEqual(['Inbox']);
    const asSent = $$('[data-testid="view-chips"] button').find((b) => b.textContent === 'As sent');
    await act(async () => (asSent as HTMLButtonElement).click());
    await settle();
    expect($$('[data-testid="sent-lead"]')).toHaveLength(5);
  });
});

describe('reasons for unknown, in plain words', () => {
  it('every reason of the shared list has words of its own, never the code', () => {
    for (const reason of UNKNOWN_REASONS) {
      const words = unknownWords(u(reason));
      expect(words).not.toContain('_');
      expect(words.length).toBeGreaterThan(10);
    }
  });

  it('a failed service is named with how it failed, the detail is kept, and the first cause is said', () => {
    expect(unknownWords(u('infra', { infra: { service: 'vision', kind: 'budget' } }))).toBe('the vision service is out of budget');
    expect(unknownWords(u('infra'))).toBe('a service failed');
    expect(unknownWords(u('evidence_missing', { detail: 'frame 12' }))).toBe(
      'a needed measurement or screenshot did not arrive (frame 12)',
    );
    expect(unknownWords(u('diverged', { cause: u('ambiguous', { cause: u('app_unhealthy') }) }))).toBe(
      'the replay did not reach the place where it was seen, because the app was not healthy',
    );
  });

  it('a check that waits says so before anything else; a verdict that could say is not explained', () => {
    expect(checkLine({ status: 'checking', verdict: null, waiting: u('infra', { infra: { service: 'engine', kind: 'outage' } }) })).toBe(
      'Waiting for the checker: the engine service was down',
    );
    expect(checkLine({ status: 'reproduced', verdict: { type: 'reproduced' }, waiting: null })).toBeNull();
    // Checked again after it could not be checked: the old reason is not shown beside the new status.
    expect(checkLine({ status: 'checking', verdict: { type: 'could_not_check', reason: u('diverged') }, waiting: null })).toBeNull();
  });

  it('a blocked job says why; a job that ended another way says nothing here', () => {
    expect(blockedLine({ outcome: { type: 'blocked', reason: u('app_unhealthy', { detail: 'the app shows a blank page' }) } })).toBe(
      'Blocked: the app was not healthy (the app shows a blank page)',
    );
    expect(blockedLine({ outcome: { type: 'failed', error: 'the container exited' } })).toBeNull();
    expect(blockedLine({})).toBeNull();
  });
});

describe('the checker of a run and the targets it assigned', () => {
  it('a run says who checks it; a run from before that was recorded says so', async () => {
    expect(checkerLabel({ checker: 'engine' })).toBe('checked by the engine');
    expect(checkerLabel({ checker: 'builtin' })).toBe('checked by the built-in checks');
    expect(checkerSuffix({ checker: 'builtin' })).toBe(' · Built-in checks');
    expect(checkerSuffix({})).toBe('');
    await renderApp('/runs/run_tb0002');
    expect(host.querySelector('.page-sub, main')?.textContent).toContain('checker not recorded');
  });

  it('skipped assignments are counted by reason, most first, in words', async () => {
    expect(assignmentsLine({ open: 1, executed: 4, skipped: 3, skipped_by: { no_route: 1, not_visible: 2 }, follow_rate: 4 / 7 })).toBe(
      'Assigned targets: 4 done · 3 skipped (2 element not on the screen, 1 no way to the screen) · 1 open',
    );
    expect(assignmentsLine({ open: 0, executed: 2, skipped: 0, skipped_by: {}, follow_rate: 1 })).toBe(
      'Assigned targets: 2 done · 0 skipped',
    );
    // A reason code this dashboard does not know is shown as it came.
    expect(assignmentsLine({ open: 0, executed: 0, skipped: 1, skipped_by: { too_far: 1 }, follow_rate: 0 })).toContain('1 too_far');
    expect(assignmentsLine({ open: 0, executed: 0, skipped: 0, skipped_by: {}, follow_rate: null })).toBeNull();
    expect(assignmentsLine(undefined)).toBeNull();
    await renderApp('/runs/run_tb0002');
    expect(text('[data-testid="run-assignments"]')).toEqual([
      'Assigned targets: 14 done · 3 skipped (2 element not on the screen, 1 no way to the screen)',
    ]);
  });
});

describe('app instances on the Health page', () => {
  const row: HealthCheck = {
    id: 'target:net:http://app:3000',
    kind: 'target',
    name: 'Target app · http://app:3000',
    status: 'fail',
    detail: 'instance app-1 failed its start screen check',
    metric: null,
    fix: 'Open the app as a new session sees it',
    checked_at: '2026-11-28T00:00:00Z',
    duration_ms: 0,
    source: { by: 'agent', name: null, at: '2026-11-28T00:00:00Z' },
    unhealthy: [
      {
        project_id: 'prj_taskboard',
        instance_id: 'app-1',
        check: 'start_screen',
        detail: 'the app shows a blank page',
        reporter: 'agent',
        at: '2026-11-28T00:00:00Z',
      },
      { project_id: 'prj_taskboard', instance_id: 'app-2', check: 'reachable', detail: '', reporter: 'host', at: '2026-11-28T00:00:06Z' },
    ],
  };
  const show = (c: HealthCheck) =>
    act(() => root.render(<HealthRow c={c} now={Date.parse('2026-11-28T00:00:12Z')} testing={false} onTest={() => {}} />));

  it('the row of an app lists each unhealthy instance with the check that failed, who said so and when', () => {
    show(row);
    expect(text('[data-testid="health-instances"] li')).toEqual([
      'app-1 · start screen check failed: the app shows a blank page · said the agent 12 s ago',
      'app-2 · reachable check failed · said a host 6 s ago',
    ]);
    // The agent that said so has no name here: the line does not print a placeholder for it.
    expect(text('[data-testid="health-source"]')[0]).toMatch(/^reported by an agent at job start, /);
  });

  it('a row without unhealthy instances has no such list', () => {
    show({ ...row, status: 'ok', unhealthy: [] });
    expect($$('[data-testid="health-instances"]')).toHaveLength(0);
  });
});
