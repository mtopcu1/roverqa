// Property tests for untrusted WebSocket frames: whatever a connected agent or host supervisor sends, control either
// handles it or closes that one connection with a protocol error (4006). It never throws past the hub, never logs an
// unhandled error, and the next connection works as before.
import { AgentMessage, CloseCode, HOST_PROTOCOL_VERSION, HostMessage, PROTOCOL_VERSION } from '@roverqa/shared';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { FakeAgent } from './fake-agent.js';
import { serverControl } from './helpers/control.js';
import { FakeSupervisor, joinHost } from './helpers/fake-supervisor.js';
import { fuzz } from './helpers/fuzz.js';

const types = (schema: z.ZodType) =>
  (schema as unknown as { options: { shape: { type: { value: string } } }[] }).options.map((o) => o.shape.type.value);

/** A raw frame: any text, any JSON, or a frame of a known type with odd envelope fields and any payload. */
const frame = (schema: z.ZodType, v: number) =>
  fc.oneof(
    fc.string({ maxLength: 60 }),
    fc.json({ maxDepth: 3 }),
    fc.constantFrom('', '{}', '[]', 'null', '{"type":"__proto__"}', `{"v":${v},"type":"hello"}`, `${'['.repeat(5000)}${']'.repeat(5000)}`),
    fc
      .record(
        {
          v: fc.oneof(fc.constant(v), fc.integer()),
          id: fc.string({ maxLength: 8 }),
          ts: fc.oneof(fc.constant(new Date(0).toISOString()), fc.string({ maxLength: 8 })),
          type: fc.constantFrom(...types(schema)),
          payload: fc.oneof(fc.object({ maxDepth: 2 }), fc.jsonValue({ maxDepth: 2 })),
          seq: fc.oneof(fc.integer({ min: -2, max: 1_000 }), fc.double(), fc.constant(Number.MAX_SAFE_INTEGER)),
        },
        { requiredKeys: ['type'] },
      )
      .map((f) => JSON.stringify(f)),
  );

/** `p`, or a rejection after `ms`: a hub that neither answers nor closes fails the property instead of hanging. */
const within = <T>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`no ${what} within ${ms} ms`)), ms))]);

type Log = { level: string; msg: string; extra?: Record<string, unknown> };

describe('agent hub frames (property)', () => {
  let srv: Awaited<ReturnType<typeof serverControl>>;
  const logs: Log[] = [];
  beforeAll(async () => {
    srv = await serverControl({ log: (level, msg, extra) => logs.push({ level, msg, extra }) });
  });
  afterAll(() => srv.cleanup());

  it('handles any frame or closes with a protocol error, and stays up', async () => {
    await fc.assert(
      fc.asyncProperty(frame(AgentMessage, PROTOCOL_VERSION), async (raw) => {
        const agent = new FakeAgent({ url: srv.url, token: srv.agentToken });
        expect((await within(agent.connect(), 5_000, 'welcome')).type).toBe('welcome');
        const before = logs.length;
        agent.ws!.send(raw);
        // A heartbeat behind it: answered when the frame was handled, never sent when the frame closed the socket.
        const outcome = await within(
          Promise.race([agent.waitClose().then((code) => ({ code })), agent.heartbeat().then(() => ({ code: null }))]),
          5_000,
          'heartbeat.ack or close',
        );
        if (outcome.code !== null) expect(outcome.code).toBe(CloseCode.protocolError);
        // An agent's own `log` frame at level error is relayed as `agent: …`; anything else at error is control's.
        expect(logs.slice(before).filter((l) => l.level === 'error' && !l.msg.startsWith('agent: '))).toEqual([]);
        agent.ws!.terminate();
      }),
      fuzz(),
    );
  });
});

describe('host hub frames (property)', () => {
  let srv: Awaited<ReturnType<typeof serverControl>>;
  let host: { hostId: string; credential: string };
  const logs: Log[] = [];
  beforeAll(async () => {
    srv = await serverControl({ log: (level, msg, extra) => logs.push({ level, msg, extra }) });
    host = await joinHost(srv.url, srv.apiToken, { name: 'fuzz', max_agents: 1, agent_image: 'example/agent:1' });
  });
  afterAll(() => srv.cleanup());

  it('handles any frame or closes with a protocol error, and stays up', async () => {
    await fc.assert(
      fc.asyncProperty(frame(HostMessage, HOST_PROTOCOL_VERSION), async (raw) => {
        const sup = new FakeSupervisor(srv.url, host.credential, host.hostId);
        expect((await within(sup.connect(), 5_000, 'host.welcome')).type).toBe('host.welcome');
        const before = logs.length;
        sup.ws.send(raw);
        // A second host.hello behind it is always a protocol error: the socket closes with 4006 either way, after
        // the frame was handled or because of it.
        sup.send('host.hello', {});
        expect(await within(sup.waitClose(), 5_000, 'close')).toBe(CloseCode.protocolError);
        expect(logs.slice(before).filter((l) => l.level === 'error')).toEqual([]);
      }),
      fuzz(),
    );
  });
});
