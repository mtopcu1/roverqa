// @vitest-environment happy-dom
// Filing a finding as a GitHub issue: the cache patch that shows the issue at once, and the failure dialog's advice.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type ApiResponse, type Finding, FixtureBundle, FixtureFiles, findingSummary } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { type Api, ApiRequestError } from '../src/data/api.js';
import { fileIssueHelp, withFinding } from '../src/data/file-issue.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider, qk, useFileIssue } from '../src/data/hooks.js';
import { FindingsPage } from '../src/pages/Findings.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// happy-dom gives import.meta.url no file path, so read the sample dataset from the package directory (test/load.ts's way).
const loadBundle = () =>
  FixtureBundle.parse(
    Object.fromEntries(
      Object.keys(FixtureFiles).map((k) => [
        k,
        JSON.parse(readFileSync(resolve(process.cwd(), `../shared/fixtures/taskboard/${k}.json`), 'utf8')),
      ]),
    ),
  );

const finding = (id: string, issue: Finding['issue'] = null) => ({ id, issue, repro_path: [] }) as unknown as Finding;

describe('withFinding', () => {
  it('swaps the finding in by id, as the list shows it, and keeps the rest', () => {
    const a = findingSummary(finding('fnd_a'));
    const b = findingSummary(finding('fnd_b'));
    const filed = finding('fnd_b', { number: 7 } as Finding['issue']);
    const page = { items: [a, b], next_cursor: 'c1' };
    const out = withFinding(page, filed)!;
    expect(out.items).toEqual([a, findingSummary(filed)]);
    expect(out.items[1]).not.toHaveProperty('repro_path');
    expect(out.next_cursor).toBe('c1');
    expect(page.items[1]).toBe(b);
  });

  it('leaves a page without the finding, or no page, untouched', () => {
    const page = { items: [findingSummary(finding('fnd_a'))] };
    expect(withFinding(page, finding('fnd_x'))).toBe(page);
    expect(withFinding(undefined, finding('fnd_x'))).toBeUndefined();
  });
});

describe('fileIssueHelp', () => {
  it('sends a project without a repository to Settings', () => {
    const h = fileIssueHelp(new ApiRequestError(503, 'unavailable', 'no repo'), false);
    expect(h).toMatchObject({ message: 'no repo', settings: true });
    expect(h.hint).toMatch(/Connect one in Settings, then retry/);
  });

  it('sends a GitHub failure to Settings with the message as control said it', () => {
    const msg = 'GitHub: no access to example-org/taskboard (404 while writing the evidence branch)';
    const h = fileIssueHelp(new ApiRequestError(503, 'unavailable', msg), true);
    expect(h.message).toBe(msg);
    expect(h.settings).toBe(true);
    expect(h.hint).toMatch(/issue repository and GitHub access in Settings/);
  });

  it('says what to do for network, auth, conflict and missing findings, without Settings', () => {
    const hint = (code: ApiRequestError['code']) => fileIssueHelp(new ApiRequestError(0, code, 'x'), true);
    expect(hint('network')).toMatchObject({ settings: false, hint: expect.stringMatching(/Control did not answer/) });
    expect(hint('unauthorized')).toMatchObject({ settings: false, hint: expect.stringMatching(/Sign in again/) });
    expect(hint('forbidden').settings).toBe(false);
    expect(hint('conflict')).toMatchObject({ settings: false, hint: expect.stringMatching(/filed already/) });
    expect(hint('not_found').settings).toBe(false);
  });

  it('reads a GitHub answer as a GitHub problem, not as the finding having changed', () => {
    const msg = 'GitHub: the repository example-org/sample-app is empty (409): push any commit to it, then retry';
    for (const code of ['conflict', 'unavailable'] as const) {
      const h = fileIssueHelp(new ApiRequestError(409, code, msg, [], undefined, { github_status: 409 }), true);
      expect(h.message).toBe(msg);
      expect(h.hint).not.toMatch(/finding changed/);
      expect(h.settings).toBe(true);
    }
  });

  it('reads a control error as a control error, with its ref, and without Settings', () => {
    const h = fileIssueHelp(new ApiRequestError(500, 'internal', 'internal error', [], '01REF'), true);
    expect(h.hint).not.toMatch(/issue repository|finding changed/);
    expect(h.hint).toMatch(/Control hit an error.*01REF.*control's log/);
    expect(h.settings).toBe(false);
  });

  it('reads a proxy error page as control not answering', () => {
    const h = fileIssueHelp(new ApiRequestError(502, 'network', 'Control did not answer (HTTP 502)'), true);
    expect(h.hint).toMatch(/Control did not answer/);
    expect(h.settings).toBe(false);
  });

  it('reads a plain error', () => {
    expect(fileIssueHelp('boom', true).message).toBe('boom');
  });
});

function Probe({ onReady }: { onReady: (mutate: (id: string) => Promise<Finding>) => void }) {
  onReady(useFileIssue().mutateAsync);
  return null;
}

describe('useFileIssue', () => {
  it('puts the filed finding into the cached list and the finding query right away', async () => {
    const api = createFixtureApi(loadBundle(), { speed: 1 });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const listArgs = { params: { project_id: 'prj_taskboard' }, query: { limit: 500 } } as const;
    qc.setQueryData(qk('listFindings', listArgs), await api.call('listFindings', listArgs));
    const before = qc.getQueryData<ApiResponse<'listFindings'>>(qk('listFindings', listArgs))!;
    expect(before.items.find((f) => f.id === 'fnd_tb0002')?.issue).toBeNull();

    let mutate: ((id: string) => Promise<Finding>) | null = null;
    const root = createRoot(document.createElement('div'));
    await act(async () =>
      root.render(
        <QueryClientProvider client={qc}>
          <ApiProvider api={api}>
            <Probe onReady={(m) => (mutate = m)} />
          </ApiProvider>
        </QueryClientProvider>,
      ),
    );
    let filed: Finding | null = null;
    await act(async () => {
      filed = await mutate!('fnd_tb0002');
    });
    const after = qc.getQueryData<ApiResponse<'listFindings'>>(qk('listFindings', listArgs))!;
    const row = after.items.find((f) => f.id === 'fnd_tb0002')!;
    expect(row.status).toBe('filed');
    expect(row.issue?.number).toBe(filed!.issue!.number);
    expect(qc.getQueryData(qk('getFinding', { params: { finding_id: 'fnd_tb0002' } }))).toEqual(filed);
    act(() => root.unmount());
  });
});

/** Polls until `check` passes (React Query and the router settle over several ticks). */
async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await act(() => new Promise((r) => setTimeout(r, 10)));
  }
}

describe('Create GitHub issue on the findings page', () => {
  it('shows a spinner while filing, and Retry after a failure files the issue', async () => {
    const fixtures = createFixtureApi(loadBundle(), { speed: 1 });
    // file_issue waits for the test to settle it, so the busy states can be seen: the first attempt fails, the next
    // goes to the sample dataset.
    const pending: { settle: () => void }[] = [];
    let attempts = 0;
    const api: Api = {
      ...fixtures,
      call: ((op, args) => {
        // The project loads last, as it can on a busy machine: the button is there but disabled until it does.
        if (op === 'getProject') return new Promise((r) => setTimeout(r, 150)).then(() => fixtures.call(op, args));
        if (op !== 'findingAction') return fixtures.call(op, args);
        const attempt = ++attempts;
        return new Promise((resolve, reject) =>
          pending.push({
            settle: () =>
              attempt === 1
                ? reject(new ApiRequestError(503, 'unavailable', 'GitHub: no access to example-org/taskboard'))
                : resolve(fixtures.call(op, args)),
          }),
        );
      }) as Api['call'],
    };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () =>
      root.render(
        <QueryClientProvider client={qc}>
          <ApiProvider api={api}>
            <MemoryRouter initialEntries={['/findings/fnd_tb0002']}>
              <Routes>
                <Route path="/findings/:findingId" element={<FindingsPage />} />
              </Routes>
            </MemoryRouter>
          </ApiProvider>
        </QueryClientProvider>,
      ),
    );
    const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    // The button shows before the project has loaded, disabled until it has; a click before then does nothing.
    await until(() => (q('file-issue') as HTMLButtonElement | null)?.disabled === false);
    const button = q('file-issue')!;
    expect(button.textContent).toBe('Create GitHub issue');

    await act(async () => button.click());
    await until(() => pending.length === 1 && q('file-issue')?.textContent?.trim() === 'Creating issue…');
    const busy = q('file-issue') as HTMLButtonElement;
    expect(busy.querySelector('.spinner')).not.toBeNull();
    expect(busy.getAttribute('aria-busy')).toBe('true');
    expect(busy.disabled).toBe(true);
    expect(q('file-issue-dialog')).toBeNull();

    await act(async () => pending[0]!.settle());
    await until(() => q('file-issue-dialog')?.dataset.outcome === 'failed');
    expect(q('file-issue-error')?.textContent).toBe('GitHub: no access to example-org/taskboard');
    const primary = () => q('file-issue-dialog')!.querySelector<HTMLButtonElement>('.modal-foot .btn.primary')!;
    expect(primary().textContent).toBe('Retry');
    expect(document.activeElement).toBe(primary());

    await act(async () => primary().click());
    await until(() => pending.length === 2 && primary().textContent?.trim() === 'Creating issue…');
    expect(primary().querySelector('.spinner')).not.toBeNull();
    expect(primary().disabled).toBe(true);

    await act(async () => pending[1]!.settle());
    await until(() => q('file-issue-dialog')?.dataset.outcome === 'created');
    expect(q('file-issue-created')?.textContent).toBe('Issue #44 created in example-org/taskboard');
    const open = q('file-issue-dialog')!.querySelector('a.btn.primary')!;
    expect(open.textContent).toBe('Open issue');
    expect(open.getAttribute('target')).toBe('_blank');
    expect(document.activeElement).toBe(open);
    expect(q('file-issue')).toBeNull();
    expect(q('open-issue')?.textContent).toBe('Open issue #44');

    act(() => root.unmount());
    host.remove();
  });
});
