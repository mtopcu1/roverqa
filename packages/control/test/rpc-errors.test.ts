// RPC error codes say whose fault it was: bad params from the agent are `invalid_params`; a result that fails its own
// contract schema is control's bug, so the agent gets `internal` and control logs an error.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeAgent } from './fake-agent.js';
import { serverControl } from './helpers/control.js';

type Srv = Awaited<ReturnType<typeof serverControl>>;
let srv: Srv;
let logs: { level: string; msg: string; extra?: unknown }[];

beforeEach(async () => {
  logs = [];
  srv = await serverControl({ helloTimeoutMs: 200, log: (level, msg, extra) => logs.push({ level, msg, extra }) });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await srv.cleanup();
});

describe('RPC error codes', () => {
  it('params that fail the contract are invalid_params, and nothing is logged as an error', async () => {
    const agent = new FakeAgent({ url: srv.url, token: srv.agentToken });
    await agent.connect();
    try {
      // biome-ignore lint/suspicious/noExplicitAny: deliberately wrong params.
      await expect(agent.rpc('blob.missing', { sha256: 'not-a-list' } as any)).rejects.toMatchObject({ code: 'invalid_params' });
      expect(logs.filter((l) => l.level === 'error')).toEqual([]);
    } finally {
      agent.close();
    }
  });

  it("a result that fails its contract schema is internal (control's bug), logged once as an error", async () => {
    // biome-ignore lint/suspicious/noExplicitAny: a service returning the wrong shape.
    vi.spyOn(srv.control.blobs, 'missing').mockReturnValue(42 as any);
    const agent = new FakeAgent({ url: srv.url, token: srv.agentToken });
    await agent.connect();
    try {
      await expect(agent.rpc('blob.missing', { sha256: [] })).rejects.toMatchObject({ code: 'internal' });
      const errors = logs.filter((l) => l.level === 'error');
      expect(errors).toHaveLength(1);
      expect(errors[0]!.msg).toBe('rpc result failed its contract schema');
      expect(errors[0]!.extra).toMatchObject({ method: 'blob.missing' });
    } finally {
      agent.close();
    }
  });

  it('a handler that throws a plain error: the agent gets a reference, not the text; control logs the stack', async () => {
    vi.spyOn(srv.control.blobs, 'missing').mockImplementation(() => {
      throw new TypeError("Cannot read properties of undefined (reading 'sha256')");
    });
    const agent = new FakeAgent({ url: srv.url, token: srv.agentToken });
    await agent.connect();
    try {
      const err = (await agent.rpc('blob.missing', { sha256: [] }).catch((e: unknown) => e)) as { code: string; message: string };
      expect(err.code).toBe('internal');
      expect(err.message).not.toContain('Cannot read');
      expect(err.message).toMatch(/^internal error \(see control log, rpc \S+\)$/);
      const errors = logs.filter((l) => l.level === 'error');
      expect(errors).toHaveLength(1);
      expect(errors[0]!.msg).toBe('rpc failed');
      const extra = errors[0]!.extra as { request_id: string; error: string; stack: string };
      expect(err.message).toContain(extra.request_id);
      expect(extra.error).toContain('Cannot read');
      expect(extra.stack).toMatch(/TypeError[^\n]*\n\s+at /);
    } finally {
      agent.close();
    }
  });
});
