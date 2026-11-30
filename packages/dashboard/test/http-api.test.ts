import { LIVE_EVENT_TYPES, LiveEvent } from '@roverqa/shared';
import { describe, expect, it, vi } from 'vitest';
import { ApiRequestError, buildPath, buildQuery, createHttpApi } from '../src/data/api.js';
import { loadBundle } from './load.js';

const bundle = loadBundle();
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('path and query building', () => {
  it('fills parameters and encodes them', () => {
    expect(buildPath('/api/v1/runs/{run_id}', { run_id: 'run_a b' })).toBe('/api/v1/runs/run_a%20b');
    expect(() => buildPath('/api/v1/runs/{run_id}', {})).toThrow(/run_id/);
  });
  it('drops empty values and sorts keys', () => {
    expect(buildQuery({ limit: 10, cursor: undefined, after_seq: 0, status: '' })).toBe('?after_seq=0&limit=10');
    expect(buildQuery(undefined)).toBe('');
  });
});

describe('HTTP client', () => {
  it('calls the route from API_ROUTES and validates the response', async () => {
    const fetch = vi.fn(async () => json(200, bundle.findings[0]));
    const api = createHttpApi({ fetch: fetch as never, baseUrl: 'http://control:8640' });
    const f = await api.call('getFinding', { params: { finding_id: 'fnd_tb0001' } });
    expect(f.id).toBe('fnd_tb0001');
    expect(fetch).toHaveBeenCalledWith('http://control:8640/api/v1/findings/fnd_tb0001', expect.objectContaining({ method: 'GET' }));
  });
  it('sends JSON bodies with the route method', async () => {
    const fetch = vi.fn(async () => json(200, { queued: true }));
    const api = createHttpApi({ fetch: fetch as never });
    await api.call('commandAgent', { params: { agent_id: 'agt_container1' }, body: { command: 'pause' } });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/v1/agents/agt_container1/commands');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ command: 'pause' });
  });
  it('passes the query signal to fetch, so a cancelled refetch frees its connection', async () => {
    const fetch = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_, reject) =>
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
        ),
    );
    const api = createHttpApi({ fetch: fetch as never });
    const ctl = new AbortController();
    const p = api.call('getRun', { params: { run_id: 'run_x1234' } }, { signal: ctl.signal });
    ctl.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect((fetch.mock.calls[0]![1] as RequestInit).signal).toBe(ctl.signal);
  });
  it('maps ApiError bodies to ApiRequestError', async () => {
    const api = createHttpApi({ fetch: (async () => json(404, { error: { code: 'not_found', message: 'no such run' } })) as never });
    await expect(api.call('getRun', { params: { run_id: 'run_x1234' } })).rejects.toMatchObject({
      status: 404,
      code: 'not_found',
      message: 'no such run',
    });
  });
  it('shows the request id of a server error so it can be found in the control logs', async () => {
    const body = { error: { code: 'internal', message: 'internal error', request_id: '01J0000000000000000000000Z' } };
    const api = createHttpApi({ fetch: (async () => json(500, body)) as never });
    await expect(api.call('getRun', { params: { run_id: 'run_x1234' } })).rejects.toMatchObject({
      status: 500,
      requestId: '01J0000000000000000000000Z',
      message: 'internal error (ref 01J0000000000000000000000Z)',
    });
    const notFound = createHttpApi({
      fetch: (async () => json(404, { error: { code: 'not_found', message: 'no such run', request_id: 'r1' } })) as never,
    });
    await expect(notFound.call('getRun', { params: { run_id: 'run_x1234' } })).rejects.toMatchObject({ message: 'no such run' });
  });
  it('keeps the field errors of a validation failure and shows them in the message', async () => {
    const body = {
      error: {
        code: 'bad_request',
        message: 'validation failed',
        details: [
          { path: 'embedder.match_threshold', message: 'Number must be less than or equal to 1' },
          { path: 'embedder.grey_zone_candidates', message: 'Number must be less than or equal to 10' },
        ],
      },
    };
    const api = createHttpApi({ fetch: (async () => json(400, body)) as never });
    const err = await api.call('updateSettings', { body: {} as never }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiRequestError);
    expect((err as ApiRequestError).fields).toEqual(body.error.details);
    expect((err as Error).message).toBe(
      'validation failed: embedder.match_threshold: Number must be less than or equal to 1; ' +
        'embedder.grey_zone_candidates: Number must be less than or equal to 10',
    );
  });
  it('keeps the message as it is when the error has no field details', async () => {
    const api = createHttpApi({
      fetch: (async () => json(400, { error: { code: 'bad_request', message: 'bad', details: { other: 1 } } })) as never,
    });
    await expect(api.call('getRun', { params: { run_id: 'run_x1234' } })).rejects.toMatchObject({ message: 'bad', fields: [] });
  });
  it('rejects responses that break the contract', async () => {
    const api = createHttpApi({ fetch: (async () => json(200, { id: 'nope' })) as never });
    await expect(api.call('getFinding', { params: { finding_id: 'fnd_tb0001' } })).rejects.toBeInstanceOf(ApiRequestError);
  });
  it('keeps the details of an error body, such as what still uses a secret', async () => {
    const details = { used_by: [{ ref: 'secret:GH', path: 'github.token_ref', label: 'GitHub · sample' }] };
    const api = createHttpApi({
      fetch: (async () => json(409, { error: { code: 'conflict', message: 'secret GH is still used', details } })) as never,
    });
    await expect(api.call('deleteSecret', { params: { name: 'GH' }, query: { force: 'false' } })).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
      details,
    });
  });
  it.each([502, 503, 504])('reads a proxy page with HTTP %i as control not answering, without internal names', async (status) => {
    const page = new Response('<html><body><h1>Bad Gateway</h1></body></html>', { status, headers: { 'content-type': 'text/html' } });
    const api = createHttpApi({ fetch: (async () => page) as never });
    const err = (await api
      .call('putPersona', { params: { project_id: 'prj_x1234', persona_id: 'per_x1234' }, body: {} as never })
      .catch((e) => e)) as ApiRequestError;
    expect(err).toBeInstanceOf(ApiRequestError);
    expect(err.code).toBe('network');
    expect(err.status).toBe(status);
    expect(err.message).not.toMatch(/[a-z]+[A-Z]\w*/);
    expect(err.message).toContain(`HTTP ${status}`);
    expect(err.message).toMatch(/retry/i);
  });
  it('names no internal operation for another status without an error body', async () => {
    const api = createHttpApi({ fetch: (async () => new Response('nope', { status: 418 })) as never });
    const err = (await api.call('getHealth').catch((e) => e)) as ApiRequestError;
    expect(err.code).toBe('internal');
    expect(err.message).toContain('HTTP 418');
    expect(err.message).not.toMatch(/getHealth/);
  });
  it('says a web page came back instead of control’s answer, without the validation dump', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = new Response('<html>Sign in</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    const api = createHttpApi({ fetch: (async () => page) as never });
    const err = (await api.call('getMe').catch((e) => e)) as ApiRequestError;
    expect(err).toBeInstanceOf(ApiRequestError);
    expect(err.message).not.toMatch(/invalid_type|"code"|getMe/);
    expect(err.message).toMatch(/web page.*proxy or login page/);
    warn.mockRestore();
  });
  it('asks for a reload when control’s answer doesn’t match this dashboard, and keeps the detail in the console', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const api = createHttpApi({ fetch: (async () => json(200, { id: 'nope' })) as never });
    const err = (await api.call('getFinding', { params: { finding_id: 'fnd_tb0001' } }).catch((e) => e)) as ApiRequestError;
    expect(err.message).toMatch(/didn't match this dashboard version: reload the page/);
    expect(err.message).not.toMatch(/invalid_type|getFinding/);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/getFinding.*invalid_type/s));
    warn.mockRestore();
  });
  it('reports network failures', async () => {
    const api = createHttpApi({
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as never,
    });
    await expect(api.call('getHealth')).rejects.toMatchObject({ code: 'network' });
  });
  it('builds blob URLs from the sha256', () => {
    expect(createHttpApi().blobUrl('ab'.repeat(32))).toBe(`/api/v1/blobs/${'ab'.repeat(32)}`);
  });
  it('subscribes to every LiveEvent type over SSE and validates payloads', () => {
    const listeners = new Map<string, (m: MessageEvent) => void>();
    const es = { addEventListener: (t: string, h: (m: MessageEvent) => void) => listeners.set(t, h), close: vi.fn(), onmessage: null };
    const api = createHttpApi({ eventSource: () => es as never });
    const got: unknown[] = [];
    const stop = api.subscribe('prj_taskboard', (e) => got.push(e));
    // Every option of the contract's LiveEvent union, with no list to keep by hand.
    const contractTypes = LiveEvent.options.map((o) => o.shape.type.value);
    expect([...LIVE_EVENT_TYPES].sort()).toEqual([...contractTypes].sort());
    // Plus `ready`, the stream's own hello, which is not a LiveEvent.
    expect([...listeners.keys()].sort()).toEqual([...contractTypes, 'ready'].sort());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    listeners.get('step.created')!({ data: JSON.stringify({ type: 'step.created', step: bundle.steps[0] }) } as MessageEvent);
    listeners.get('map.updated')!({ data: JSON.stringify({ type: 'map.updated', map_version: 'bad' }) } as MessageEvent);
    expect(got).toHaveLength(1);
    // A bad event is dropped, but not silently.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/map\.updated.*does not match the contract/);
    warn.mockRestore();
    stop();
    expect(es.close).toHaveBeenCalled();
  });
});
