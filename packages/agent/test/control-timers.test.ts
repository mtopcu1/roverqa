// Timer durations that come from control (heartbeat interval, stop grace) are kept within bounds before they reach a
// timer: a delay past Node's limit (2^31 - 1 ms) fires after 1 ms, and a 1 ms heartbeat floods control.
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AGENT_WS_PATH, PROTOCOL_VERSION } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { boundedMs, HEARTBEAT_MAX_MS, HEARTBEAT_MIN_MS, MAX_STOP_GRACE_MS } from '../src/timeouts.js';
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

/** A control that welcomes with `heartbeatMs` and counts the heartbeats it gets. */
async function control(heartbeatMs: number) {
  let heartbeats = 0;
  const http = createServer();
  const wss = new WebSocketServer({ noServer: true });
  http.on('upgrade', (req, sock, head) => {
    if (req.url !== AGENT_WS_PATH) return sock.destroy();
    wss.handleUpgrade(req, sock, head, (ws) => {
      ws.on('message', (data) => {
        const f = JSON.parse(String(data)) as { type: string };
        if (f.type === 'heartbeat') heartbeats++;
        if (f.type !== 'hello') return;
        ws.send(
          JSON.stringify({
            v: PROTOCOL_VERSION,
            id: 'c-welcome',
            ts: new Date().toISOString(),
            type: 'welcome',
            payload: {
              protocol_version: PROTOCOL_VERSION,
              agent_id: 'agt_mock0001',
              connection_id: 'conn-1',
              resume_token: 'rt',
              heartbeat_interval_ms: heartbeatMs,
              last_agent_seq: 0,
              server_time: new Date().toISOString(),
            },
          }),
        );
      });
    });
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>((r) => http.close(() => r())));
  cleanups.push(() => wss.close());
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, heartbeats: () => heartbeats };
}

describe('timer durations from control', () => {
  it('boundedMs keeps a value within [min, max]; NaN takes the minimum', () => {
    expect(boundedMs(5_000, 1_000, 10_000)).toBe(5_000);
    expect(boundedMs(1, 1_000, 10_000)).toBe(1_000);
    expect(boundedMs(2 ** 31, 1_000, 10_000)).toBe(10_000);
    expect(boundedMs(Number.POSITIVE_INFINITY, 0, 10_000)).toBe(10_000);
    expect(boundedMs(Number.NaN, 0, 10_000)).toBe(0);
    expect(boundedMs(-5, 0, 10_000)).toBe(0);
    // The bounds themselves fit a Node timer.
    expect(Math.max(HEARTBEAT_MAX_MS, MAX_STOP_GRACE_MS)).toBeLessThan(2 ** 31 - 1);
    expect(HEARTBEAT_MIN_MS).toBeGreaterThanOrEqual(1_000);
  });

  for (const [label, ms] of [
    ['1 ms', 1],
    ['past the timer limit (fires after 1 ms)', 2 ** 31],
  ] as const) {
    it(`a heartbeat interval of ${label} does not flood control`, async () => {
      const c0 = await control(ms);
      const c = new ControlClient({
        controlUrl: c0.url,
        token: 't',
        name: 'agent-1',
        platform: 'linux-container',
        outbox: new DurableOutbox(mkdtempSync(path.join(tmpdir(), 'agent-timers-'))),
        heartbeat: hb,
      });
      cleanups.unshift(() => c.close());
      await c.connect();
      await new Promise((r) => setTimeout(r, 300));
      // The first heartbeat is due HEARTBEAT_MIN_MS after the welcome at the earliest.
      expect(c0.heartbeats()).toBe(0);
    });
  }
});
