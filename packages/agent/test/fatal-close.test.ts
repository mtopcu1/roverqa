// A close code that reconnecting can't fix (4001 bad token, 4002 version, 4005 revoked) ends the agent process with
// the reason, instead of leaving it idle and looking healthy.
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AGENT_WS_PATH, AgentConfig, CloseCode, PROTOCOL_VERSION } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { AgentRejectedError, runAgent } from '../src/agent.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

const frame = (type: string, payload: unknown) =>
  JSON.stringify({ v: PROTOCOL_VERSION, id: `c-${Math.random()}`, ts: new Date().toISOString(), type, payload });

const welcome = (n: number) =>
  frame('welcome', {
    protocol_version: PROTOCOL_VERSION,
    agent_id: 'agt_mock0001',
    connection_id: `conn-${n}`,
    resume_token: 'rt',
    heartbeat_interval_ms: 60_000,
    last_agent_seq: 0,
    server_time: new Date().toISOString(),
  });

/**
 * A control that answers each hello by `onHello`: close at once (`reject`), or welcome and then close (`welcome-then`).
 * Counts connections, so a reconnect would show.
 */
async function control(mode: 'reject' | 'welcome-then', code: number) {
  const seen = { connections: 0 };
  const http = createServer();
  const wss = new WebSocketServer({ noServer: true });
  http.on('upgrade', (req, sock, head) => {
    if (req.url !== AGENT_WS_PATH) return sock.destroy();
    wss.handleUpgrade(req, sock, head, (ws) => {
      seen.connections++;
      ws.on('message', (data) => {
        if ((JSON.parse(String(data)) as { type: string }).type !== 'hello') return;
        if (mode === 'reject') {
          ws.send(frame('reject', { code: 'revoked', message: 'the agent token was revoked', supported_versions: [PROTOCOL_VERSION] }));
          ws.close(code, 'revoked');
        } else {
          ws.send(welcome(seen.connections));
          setTimeout(() => ws.close(code, 'bad token'), 50);
        }
      });
    });
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  cleanups.push(
    () =>
      new Promise<void>((r) => {
        for (const c of wss.clients) c.terminate();
        wss.close();
        http.close(() => r());
      }),
  );
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, seen };
}

function agentAgainst(url: string) {
  const logs: string[] = [];
  const run = runAgent({
    agent: AgentConfig.parse({
      control_url: url,
      name: 'fatal-close-test',
      platform: 'linux-native',
      buffer_dir: mkdtempSync(path.join(tmpdir(), 'rq-fatal-')),
    }),
    token: 'tok',
    appUrl: 'http://127.0.0.1:1',
    headless: true,
    mcpCommand: { command: 'true', args: [] },
    once: false,
    maxMinutes: null,
    log: (level, msg) => logs.push(`${level}: ${msg}`),
  });
  return { run, logs };
}

const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`still pending after ${ms} ms`)), ms))]);

describe('fatal close codes end the agent', () => {
  it('a first connect closed 4005 rejects with the reason and does not say it retries', async () => {
    const c = await control('reject', CloseCode.revoked);
    const { run, logs } = agentAgainst(c.url);
    const e = await within(run, 2000).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AgentRejectedError);
    expect((e as AgentRejectedError).code).toBe(CloseCode.revoked);
    expect(String((e as Error).message)).toContain('the agent token was revoked');
    expect(logs.join('\n')).not.toContain('retrying in the background');
    expect(c.seen.connections).toBe(1);
  });

  it('a close 4001 after a welcome rejects too, without reconnecting', async () => {
    const c = await control('welcome-then', CloseCode.badToken);
    const { run } = agentAgainst(c.url);
    const e = await within(run, 3000).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AgentRejectedError);
    expect((e as AgentRejectedError).code).toBe(CloseCode.badToken);
    await new Promise((r) => setTimeout(r, 1200));
    expect(c.seen.connections).toBe(1);
  });
});
