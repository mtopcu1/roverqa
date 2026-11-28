// A frame control keeps rejecting (close 4006) must not reconnect at full speed: the backoff resets only when control
// acks something new, not on every welcome.
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AGENT_WS_PATH, PROTOCOL_VERSION } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { ControlClient } from '../src/transport/client.js';
import { DurableOutbox } from '../src/transport/outbox.js';

const hb = () => ({
  status: 'idle' as const,
  job_id: null,
  session_id: null,
  last_step_seq: null,
  context_tokens: null,
  buffered_messages: 0,
  buffered_bytes: 0,
  vision: null,
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

/** A control that welcomes every connection, acks nothing and closes 4006 on every durable frame. */
async function rejectingControl() {
  let connections = 0;
  const acked = 0;
  const http = createServer();
  const wss = new WebSocketServer({ noServer: true });
  http.on('upgrade', (req, sock, head) => {
    if (req.url !== AGENT_WS_PATH) return sock.destroy();
    wss.handleUpgrade(req, sock, head, (ws) => {
      connections++;
      ws.on('message', (data) => {
        const f = JSON.parse(String(data)) as { type: string; seq?: number };
        const base = { v: PROTOCOL_VERSION, id: `c-${Math.random()}`, ts: new Date().toISOString() };
        if (f.type === 'hello') {
          ws.send(
            JSON.stringify({
              ...base,
              type: 'welcome',
              payload: {
                protocol_version: PROTOCOL_VERSION,
                agent_id: 'agt_mock0001',
                connection_id: `conn-${connections}`,
                resume_token: 'rt',
                heartbeat_interval_ms: 60_000,
                last_agent_seq: acked,
                server_time: new Date().toISOString(),
              },
            }),
          );
        } else if (typeof f.seq === 'number') {
          ws.close(4006, 'frame failed');
        }
      });
    });
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>((r) => http.close(() => r())));
  cleanups.push(() => wss.close());
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, connections: () => connections };
}

function client(url: string) {
  const outbox = new DurableOutbox(mkdtempSync(path.join(tmpdir(), 'agent-backoff-')));
  const c = new ControlClient({
    controlUrl: url,
    token: 't',
    name: 'agent-1',
    platform: 'linux-container',
    outbox,
    heartbeat: hb,
    reconnect: { initialMs: 20, maxMs: 10_000 },
  });
  cleanups.unshift(() => c.close());
  return c;
}

describe('reconnect backoff', () => {
  it('grows while control keeps rejecting the same frame', async () => {
    const control = await rejectingControl();
    const c = client(control.url);
    await c.connect();
    c.sendDurable('job.accepted', { job_id: 'job_poison001' });
    await new Promise((r) => setTimeout(r, 1000));
    // Doubling from 20 ms: 20 + 40 + 80 + 160 + 320 = 620 ms → about 6 connections in 1 s. Reset on every welcome
    // reconnects every ~20 ms instead (dozens).
    expect(control.connections()).toBeLessThanOrEqual(8);
  });
});
