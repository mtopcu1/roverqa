// A failed tool call tells the brain what went wrong, never a stack trace: the stack stays in the agent's own log.
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionHost } from '../src/host/session.js';
import { bridgeHandler, startToolBridge, type ToolBridge } from '../src/mcp/bridge.js';

const STACK = 'Error: boom\n    at secretFn (/srv/agent/src/host/session.ts:42:7)';
let bridge: ToolBridge | null = null;
afterEach(async () => {
  await bridge?.close();
  bridge = null;
});

async function callFailing(thrown: unknown): Promise<{ reply: { text: string; isError: boolean }; logs: string[] }> {
  const logs: string[] = [];
  const host = {
    call: async () => {
      throw thrown;
    },
    maskText: (s: string) => s,
  } as unknown as SessionHost;
  bridge = await startToolBridge(
    () => host,
    (m) => logs.push(m),
  );
  const reply = await bridgeHandler(bridge.url, bridge.token)('look', {});
  return { reply, logs };
}

describe('tool bridge errors', () => {
  it('an Error sends its message; the stack goes to the local log only', async () => {
    const e = new Error('the screen did not settle');
    e.stack = STACK;
    const { reply, logs } = await callFailing(e);
    expect(reply).toEqual({ text: 'the screen did not settle', isError: true });
    expect(logs.join('\n')).toContain('secretFn');
  });

  it('an object carrying a stack never sends it', async () => {
    const { reply, logs } = await callFailing({ code: 'EBROKEN', stack: STACK });
    expect(reply.isError).toBe(true);
    expect(reply.text).not.toContain('secretFn');
    expect(reply.text).not.toContain('session.ts');
    expect(logs.join('\n')).toContain('secretFn');
  });

  it('a thrown string with a stack in it never sends the stack', async () => {
    const { reply } = await callFailing(STACK);
    expect(reply.isError).toBe(true);
    expect(reply.text).not.toContain('secretFn');
  });
});
