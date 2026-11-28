// @vitest-environment happy-dom
// Cache freshness: one table says which queries each write makes stale, every write route has an entry, and a
// mutation refreshes the same queries whichever page runs it.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { API_ROUTES, type OperationId } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import type { Api } from '../src/data/api.js';
import { AFFECTS, affected } from '../src/data/freshness.js';
import { ApiProvider, useM } from '../src/data/hooks.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = {
  mode: 'fixture',
  call: async () => ({ ok: true }),
  blobUrl: () => '',
  subscribe: () => () => {},
  now: () => Date.now(),
} as unknown as Api;

function Probe({ op, onReady }: { op: OperationId; onReady: (m: (a: never) => Promise<unknown>) => void }) {
  onReady(useM(op).mutateAsync as never);
  return null;
}

/** Run `op` through `useM` with no list of its own and return the query keys it invalidated. */
async function invalidatedBy(op: OperationId): Promise<string[]> {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const seen: string[] = [];
  const orig = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = ((f?: { queryKey?: readonly unknown[] }) => {
    if (f?.queryKey) seen.push(String(f.queryKey[0]));
    return orig(f);
  }) as typeof qc.invalidateQueries;
  let mutate: ((a: never) => Promise<unknown>) | null = null;
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <Probe op={op} onReady={(m) => (mutate = m)} />
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  seen.length = 0;
  await act(async () => {
    await mutate!({} as never);
  });
  act(() => root.unmount());
  return seen;
}

describe('cache freshness', () => {
  it('has an entry for every route that changes something', () => {
    const writes = API_ROUTES.filter((r) => r.method !== 'get').map((r) => r.operationId);
    expect(writes.filter((op) => !(op in AFFECTS))).toEqual([]);
  });

  it.each([
    // Saving a token on the GitHub page and on the Secrets page refresh the same health rows.
    ['putSecret', ['listSecrets', 'getHealthChecks', 'getHealthSummary']],
    // Removing a host from the Add host dialog and from the hosts table refresh the same views.
    ['removeHost', ['listHosts', 'getHost', 'listAgents', 'getHealthChecks']],
    // A pair decision writes a correction, from the Map page and from the pair review alike.
    ['resolveUncertainPair', ['listUncertainPairs', 'getMap', 'getScreen', 'listCorrections']],
    // The setup wizard's brain step and the Brain settings page save the same body.
    ['updateSettings', ['getSettings', 'listSecrets', 'getHealthChecks', 'getHealthSummary', 'getVisionHealth']],
  ] as const)('useM(%s) refreshes what the table lists, with no list at the call site', async (op, expected) => {
    const seen = await invalidatedBy(op);
    for (const q of expected) expect(seen).toContain(q);
  });

  it('a call site can only add to the table, never drop from it', () => {
    expect(affected('putSecret', ['getSettings'])).toEqual(expect.arrayContaining(['getHealthChecks', 'getSettings']));
  });

  it('pages do not keep their own invalidation lists', () => {
    const src = resolve(process.cwd(), 'src');
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx?$/.test(f) && !p.endsWith('freshness.ts')) files.push(p);
      }
    };
    walk(src);
    const offenders = files.flatMap((f) => {
      const text = readFileSync(f, 'utf8');
      const hits = [
        ...text.matchAll(/useM\('\w+',\s*[[\w]/g),
        ...text.matchAll(/for \(const \w+ of \[[^\]]*\] as const\)\s*qc\.invalidateQueries/g),
      ];
      return hits.map((m) => `${f.slice(src.length + 1)}: ${m[0]}`);
    });
    expect(offenders).toEqual([]);
  });
});
