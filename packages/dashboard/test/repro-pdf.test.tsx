// @vitest-environment happy-dom
// "Download all as PDF" against control: a failed download says why ("PDF failed: …") instead of a silent cancelled
// download, a 401 brings back the login form, and a good answer is saved under the finding's file name.
import { reproPdfFileName } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReproPdfButton } from '../src/components/evidence/ReproPdfButton.js';
import { createHttpApi } from '../src/data/api.js';
import { ME_KEY } from '../src/data/query-client.js';
import { loadBundle } from './load.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bundle = loadBundle();
const finding = bundle.findings[0]!;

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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
};

async function clickDownload(answer: () => Promise<Response>) {
  const fetch = vi.fn(answer);
  vi.stubGlobal('fetch', fetch);
  const qc = new QueryClient();
  const invalidate = vi.spyOn(qc, 'invalidateQueries');
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ReproPdfButton api={createHttpApi()} finding={finding} steps={[]} cover={{ area: null, screen: null, run: null }} />
      </QueryClientProvider>,
    );
  });
  await act(async () => host.querySelector<HTMLElement>('[data-testid="repro-pdf"]')!.click());
  await settle();
  return { fetch, invalidate };
}

const jsonError = (status: number, code: string, message: string, request_id?: string) =>
  new Response(JSON.stringify({ error: { code, message, request_id } }), { status, headers: { 'content-type': 'application/json' } });

describe('ReproPdfButton against control', () => {
  it('a server error says "PDF failed" with control\'s message and ref', async () => {
    const { fetch } = await clickDownload(async () => jsonError(500, 'internal', 'internal error', '01REF'));
    expect(fetch).toHaveBeenCalledWith(`/api/v1/findings/${finding.id}/repro.pdf`, expect.objectContaining({ credentials: 'same-origin' }));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('PDF failed: internal error (ref 01REF)');
  });

  it('a network failure says control cannot be reached', async () => {
    await clickDownload(async () => {
      throw new TypeError('Failed to fetch');
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/PDF failed: Cannot reach control/);
  });

  it('a 401 (session ended) asks control who is signed in, which brings back the login form', async () => {
    const { invalidate } = await clickDownload(async () => jsonError(401, 'unauthorized', 'login required'));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ME_KEY, exact: true });
  });

  it('a PDF answer is saved under the finding file name from a blob URL', async () => {
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:pdf');
    const clicks: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push(`${this.href} ${this.download}`);
    });
    await clickDownload(async () => new Response(new Blob(['%PDF-1.7'], { type: 'application/pdf' }), { status: 200 }));
    expect(created).toHaveBeenCalledOnce();
    expect(clicks).toEqual([`blob:pdf ${reproPdfFileName(finding.id)}`]);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});
