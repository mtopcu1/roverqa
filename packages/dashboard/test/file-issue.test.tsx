// @vitest-environment happy-dom
// Filing a finding as a GitHub issue: the cache patch that shows the issue at once, and the failure dialog's advice.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type ApiResponse, type Finding, FixtureBundle, FixtureFiles } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { ApiRequestError } from '../src/data/api.js';
import { fileIssueHelp, withFinding } from '../src/data/file-issue.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider, qk, useFileIssue } from '../src/data/hooks.js';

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

const finding = (id: string, issue: Finding['issue'] = null) => ({ id, issue }) as Finding;

describe('withFinding', () => {
  it('swaps the finding in by id and keeps the rest', () => {
    const a = finding('fnd_a');
    const b = finding('fnd_b');
    const filed = finding('fnd_b', { number: 7 } as Finding['issue']);
    const page = { items: [a, b], next_cursor: 'c1' };
    const out = withFinding(page, filed)!;
    expect(out.items).toEqual([a, filed]);
    expect(out.next_cursor).toBe('c1');
    expect(page.items[1]).toBe(b);
  });

  it('leaves a page without the finding, or no page, untouched', () => {
    const page = { items: [finding('fnd_a')] };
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
