import { RPC_METHODS } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { type RpcHandlers, rpcHandlers } from '../src/ws/rpc.js';

const deps = {} as unknown as Parameters<typeof rpcHandlers>[0];

describe('agent RPC handler table', () => {
  it('has exactly one handler per contract method', () => {
    expect(Object.keys(rpcHandlers(deps)).sort()).toEqual(Object.keys(RPC_METHODS).sort());
  });

  it('is checked by the compiler: a missing method or a wrong result shape does not typecheck', () => {
    const { 'blob.missing': _dropped, ...rest } = rpcHandlers(deps);
    // @ts-expect-error a table without blob.missing is not an RpcHandlers
    const missing: RpcHandlers = rest;
    // @ts-expect-error blob.missing must answer { missing: string[] }
    const wrong: RpcHandlers = { ...rest, 'blob.missing': () => ({ missng: [] }) };
    expect([missing, wrong]).toHaveLength(2);
  });
});
