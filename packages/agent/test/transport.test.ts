import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type ActionFact, DURABLE_AGENT_MESSAGES, OPTIONAL_AGENT_FRAMES } from '@roverqa/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BlobUploader } from '../src/transport/blobs.js';
import { ControlClient, type DurableControlFrame, OfflineError, wsUrlFor } from '../src/transport/client.js';
import { DurableOutbox } from '../src/transport/outbox.js';
import { assignment } from './helpers/fixtures.js';
import { MockControl } from './helpers/mock-control.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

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

async function setup(
  opts: {
    token?: string;
    autoAck?: boolean;
    reconnect?: { initialMs: number; maxMs: number };
    acceptedFrames?: readonly string[];
    legacy?: boolean;
  } = {},
) {
  const control = await new MockControl({
    autoAck: opts.autoAck ?? true,
    ...(opts.acceptedFrames ? { acceptedFrames: opts.acceptedFrames } : {}),
    ...(opts.legacy ? { legacy: true } : {}),
  }).start();
  const dir = mkdtempSync(path.join(tmpdir(), 'agent-buf-'));
  const outbox = new DurableOutbox(dir);
  const client = new ControlClient({
    controlUrl: control.url,
    token: opts.token ?? control.token,
    name: 'agent-1',
    platform: 'linux-container',
    outbox,
    heartbeat: hb,
    reconnect: opts.reconnect ?? null,
  });
  cleanups.push(async () => {
    await client.close();
    await control.stop();
  });
  return { control, client, outbox, dir };
}

describe('control client', () => {
  it('maps the control URL to the agent WebSocket path', () => {
    expect(wsUrlFor('https://control.example:8640')).toBe('wss://control.example:8640/api/v1/agent/ws');
    expect(wsUrlFor('http://127.0.0.1:1')).toBe('ws://127.0.0.1:1/api/v1/agent/ws');
  });

  it('handshakes, sends durable frames and drops them once acked', async () => {
    const { control, client, outbox } = await setup();
    await client.connect();
    expect(control.hellos).toHaveLength(1);
    expect(control.hellos[0]!.payload.resume).toEqual({ resume_token: null, last_control_seq: 0, pending_upstream: 0 });
    client.sendDurable('job.accepted', { job_id: 'job_test0001' });
    client.sendDurable('job.status', { job_id: 'job_test0001', status: 'running', detail: null });
    await control.waitFor(() => control.stored.size === 2);
    await control.waitFor(() => control.received.filter((f) => f.type !== 'hello').length === 2);
    // The ack is sent right after storing; one more round-trip (an RPC) guarantees it was processed.
    control.rpc['blob.missing'] = () => ({ missing: [] });
    await client.rpc('blob.missing', { sha256: [] });
    expect(outbox.pendingCount).toBe(0);
    expect(control.invalid).toEqual([]);
    expect(outbox.snapshot.agent_id).toBe('agt_mock0001');
  });

  it('buffers while offline and resends after a reconnect, without duplicates', async () => {
    const { control, client, outbox } = await setup({ autoAck: false });
    await client.connect();
    client.sendDurable('job.accepted', { job_id: 'job_test0001' });
    await control.waitFor(() => control.stored.size === 1);
    control.ackNow(); // control stored seq 1
    control.dropConnection();
    await new Promise<void>((r) => client.once('disconnected', () => r()));
    expect(client.online).toBe(false);
    client.sendDurable('job.status', { job_id: 'job_test0001', status: 'running', detail: null });
    client.sendDurable('job.status', { job_id: 'job_test0001', status: 'completed', detail: 'ok' });
    expect(outbox.pendingCount).toBeGreaterThanOrEqual(2);
    await expect(client.rpc('blob.missing', { sha256: [] })).rejects.toBeInstanceOf(OfflineError);

    await client.connect();
    await control.waitFor(() => control.stored.size === 3);
    expect([...control.stored.keys()].sort()).toEqual([1, 2, 3]);
    expect(control.hellos[1]!.payload.resume.resume_token).toBe('rt-1');
    // seq 1 was acked before the drop, so it was not resent.
    const resent = control.received.filter((f) => 'seq' in f && f.seq === 1);
    expect(resent).toHaveLength(1);
  });

  it('backs off while control keeps refusing the same frame, and is quick again once frames are acked', async () => {
    const { control, client, outbox } = await setup({ reconnect: { initialMs: 50, maxMs: 5_000 } });
    control.rejectSeq = 1;
    await client.connect();
    client.sendDurable('job.accepted', { job_id: 'job_test0001' });
    await new Promise((r) => setTimeout(r, 1_600));
    // 50, 100, 200, 400, 800 ms: about 5 tries in 1.6 s, not one every 50 ms (30 or more).
    expect(control.hellos.length).toBeGreaterThanOrEqual(3);
    expect(control.hellos.length).toBeLessThanOrEqual(7);
    expect(outbox.pendingCount).toBe(1);

    control.rejectSeq = null;
    await control.waitFor(() => control.stored.size === 1, 10_000);
    await control.waitFor(() => outbox.pendingCount === 0 || control.connected);
    control.ackNow();
    await new Promise((r) => setTimeout(r, 50));
    expect(outbox.pendingCount).toBe(0);
    // An ack that moved forward resets the backoff: a later drop reconnects after the initial delay.
    const before = control.hellos.length;
    const t0 = Date.now();
    control.dropConnection();
    await control.waitFor(() => control.hellos.length > before && control.connected);
    expect(Date.now() - t0).toBeLessThan(1_000);
  }, 20_000);

  it('delivers durable control frames once, acks them and dedupes resends', async () => {
    const { control, client, outbox } = await setup();
    const got: DurableControlFrame[] = [];
    client.on('durable', (f: DurableControlFrame) => got.push(f));
    await client.connect();
    control.assignJob(assignment('http://127.0.0.1:1/v1'));
    await control.waitFor(() => control.agentAcks.includes(1));
    expect(got.map((f) => f.type)).toEqual(['job.assign']);
    expect(outbox.snapshot.last_control_seq).toBe(1);
    // Reconnect: control resends everything after last_control_seq (none), and old seqs are ignored.
    control.dropConnection();
    await new Promise<void>((r) => client.once('disconnected', () => r()));
    await client.connect();
    expect(control.hellos.at(-1)!.payload.resume.last_control_seq).toBe(1);
    control.pushDurable({ type: 'job.stop', payload: { job_id: 'job_test0001', grace_ms: 1000, reason: 'test' } });
    await control.waitFor(() => control.agentAcks.includes(2));
    expect(got.map((f) => f.type)).toEqual(['job.assign', 'job.stop']);
  });

  it('runs RPCs and validates results', async () => {
    const { control, client } = await setup();
    control.rpc['blob.missing'] = (p) => ({ missing: (p as { sha256: string[] }).sha256 });
    await client.connect();
    const sha = 'a'.repeat(64);
    expect(await client.rpc('blob.missing', { sha256: [sha] })).toEqual({ missing: [sha] });
    await expect(client.rpc('memory.find_screen', { query: 'x', limit: 5 })).rejects.toThrow(/no mock/);
  });

  it('sends heartbeats in the protocol shape', async () => {
    const { control, client } = await setup();
    await client.connect();
    client.sendHeartbeat();
    await control.waitFor(() => control.received.some((f) => f.type === 'heartbeat'));
    expect(control.invalid).toEqual([]);
  });

  it('fails the handshake with a bad token', async () => {
    const { client } = await setup({ token: 'wrong' });
    await expect(client.connect()).rejects.toThrow(/4001/);
  });
});

const shaOf = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');

/** The shared sample action fact: a frame type added after protocol 1, sent only to a control that lists it. */
const fact = (): ActionFact =>
  JSON.parse(readFileSync(new URL('../../shared/fixtures/engine/action-fact.json', import.meta.url), 'utf8')) as ActionFact;
const job = 'job_test0001';
/** One round-trip after the last frame, so its ack has been processed. */
async function settle(control: MockControl, client: ControlClient) {
  control.rpc['blob.missing'] = () => ({ missing: [] });
  await client.rpc('blob.missing', { sha256: [] });
}

describe('version skew: frames added after protocol 1', () => {
  it('sends them to a control that lists them', async () => {
    const { control, client } = await setup();
    await client.connect();
    expect(client.sendDurable('action.fact', { fact: fact() })).toBe(1);
    await control.waitFor(() => control.stored.size === 1);
    expect(control.stored.get(1)?.type).toBe('action.fact');
  });

  it('keeps working against a control that does not list them: they are skipped, the rest flows gaplessly', async () => {
    const accepted = DURABLE_AGENT_MESSAGES.filter((t) => !(OPTIONAL_AGENT_FRAMES as readonly string[]).includes(t));
    const { control, client, outbox } = await setup({ acceptedFrames: accepted });
    await client.connect();
    expect(client.sendDurable('action.fact', { fact: fact() })).toBeNull();
    expect(client.sendDurable('job.accepted', { job_id: job })).toBe(1);
    await control.waitFor(() => control.stored.size === 1);
    await settle(control, client);
    expect(control.received.map((f) => f.type)).not.toContain('action.fact');
    expect(outbox.pendingCount).toBe(0);
    expect(control.invalid).toEqual([]);
  });

  it('does not wedge the outbox on an old control: frames buffered before the welcome are dropped and the rest renumbered', async () => {
    const { control, client, outbox } = await setup({ legacy: true });
    // Buffered while offline, before any welcome said what control takes.
    client.sendDurable('job.accepted', { job_id: job });
    client.sendDurable('action.fact', { fact: fact() });
    client.sendDurable('job.status', { job_id: job, status: 'running', detail: null });
    expect(outbox.pendingCount).toBe(3);
    await client.connect();
    await control.waitFor(() => control.stored.size === 2);
    await settle(control, client);
    expect([...control.stored.entries()].map(([seq, f]) => [seq, f.type])).toEqual([
      [1, 'job.accepted'],
      [2, 'job.status'],
    ]);
    expect(control.invalid).toEqual([]);
    expect(control.hellos).toHaveLength(1);
    expect(outbox.pendingCount).toBe(0);
    // Later ones are not even buffered.
    expect(client.sendDurable('action.fact', { fact: fact() })).toBeNull();
    expect(client.sendDurable('job.status', { job_id: job, status: 'completed', detail: null })).toBe(3);
    await control.waitFor(() => control.stored.size === 3);
  });
});

describe('blob uploader', () => {
  it('uploads blobs added after a pass over an empty directory', async () => {
    const control = await new MockControl().start();
    cleanups.push(() => control.stop());
    const up = new BlobUploader(mkdtempSync(path.join(tmpdir(), 'agent-blob-')), control.url, control.token);
    await up.drain();
    up.put(shaOf('later'), Buffer.from('later'));
    await up.drain();
    expect(control.blobs.get(shaOf('later'))?.toString()).toBe('later');
  });

  it('keeps blobs on disk while control is down and uploads them later', async () => {
    const control = await new MockControl().start();
    cleanups.push(() => control.stop());
    const dir = mkdtempSync(path.join(tmpdir(), 'agent-blob-'));
    const sha = shaOf('png-bytes');
    const down = new BlobUploader(dir, 'http://127.0.0.1:9', control.token);
    down.put(sha, Buffer.from('png-bytes'));
    await down.drain();
    expect(down.pending).toBe(1);
    expect(down.lastError).toBeTruthy();
    const up = new BlobUploader(dir, control.url, control.token);
    await up.drain();
    expect(up.pending).toBe(0);
    expect(control.blobs.get(sha)?.toString()).toBe('png-bytes');
  });

  it('keeps the waiting blobs under agent.max_buffer_mb and warns once when it drops new ones', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agent-blob-'));
    const logs: string[] = [];
    const MB = 1024 * 1024;
    const down = new BlobUploader(dir, 'http://127.0.0.1:9', 'tok', fetch, (m) => logs.push(m), { maxBytes: MB, retryMs: 0 });
    // 2 MB of screenshots while control is unreachable.
    for (let i = 0; i < 8; i++) down.store(shaOf(`shot-${i}`.padEnd(MB / 4, `${i}`)), Buffer.from(`shot-${i}`.padEnd(MB / 4, `${i}`)));
    const onDisk = readdirSync(path.join(dir, 'blobs')).reduce((n, f) => n + statSync(path.join(dir, 'blobs', f)).size, 0);
    expect(onDisk).toBeLessThanOrEqual(MB);
    expect(down.pending).toBe(4);
    expect(down.dropped).toBe(4);
    expect(logs.filter((m) => m.includes('max_buffer_mb'))).toHaveLength(1);
  });

  it('counts bytes already waiting from an earlier start towards agent.max_buffer_mb', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agent-blob-'));
    const first = new BlobUploader(dir, 'http://127.0.0.1:9', 'tok');
    first.store(shaOf('a'.repeat(600)), Buffer.from('a'.repeat(600)));
    const again = new BlobUploader(dir, 'http://127.0.0.1:9', 'tok', fetch, () => {}, { maxBytes: 1000 });
    again.store(shaOf('b'.repeat(600)), Buffer.from('b'.repeat(600)));
    expect(again.pending).toBe(1);
    expect(again.dropped).toBe(1);
  });

  it('drops a blob control refuses for good and uploads the rest', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agent-blob-'));
    const bad = shaOf('bomb');
    const good = shaOf('ok');
    const stored: string[] = [];
    const fake = (async (url: string) => {
      if (url.endsWith(bad)) return new Response('{"error":{"code":"bad_request","message":"image too large"}}', { status: 400 });
      stored.push(url.slice(-64));
      return new Response(null, { status: 201 });
    }) as unknown as typeof fetch;
    const logs: string[] = [];
    const up = new BlobUploader(dir, 'http://control', 'tok', fake, (m) => logs.push(m));
    up.put(bad, Buffer.from('bomb'));
    up.put(good, Buffer.from('ok'));
    await up.drain();
    await up.drain(); // the pass scheduled by the second put
    expect(stored).toEqual([good]);
    expect(up.pending).toBe(0);
    expect(up.refused).toBe(1);
    expect(logs.join('\n')).toMatch(/refused blob [0-9a-f]+ \(HTTP 400\): .*image too large/);
  });

  it('sets aside a blob control refuses with any 4xx, keeps going, and keeps the image type', async () => {
    const buffer = mkdtempSync(path.join(tmpdir(), 'agent-blob-'));
    const bad = shaOf('bad');
    const good = shaOf('jpeg-bytes');
    const types: Record<string, string | null> = {};
    const fake = (async (url: string, init: RequestInit) => {
      if (url.endsWith(bad)) return new Response('{"error":{"code":"bad_request","message":"unsupported"}}', { status: 422 });
      types[url.slice(-64)] = new Headers(init.headers).get('content-type');
      return new Response(null, { status: 201 });
    }) as unknown as typeof fetch;
    const logs: string[] = [];
    const up = new BlobUploader(buffer, 'http://control', 'tok', fake, (m) => logs.push(m));
    up.put(bad, Buffer.from('bad'));
    up.put(good, Buffer.from('jpeg-bytes'), 'image/jpeg');
    await up.drain();
    await up.drain();
    expect(types).toEqual({ [good]: 'image/jpeg' });
    expect(up.pending).toBe(0);
    expect(up.refused).toBe(1);
    expect(readdirSync(path.join(buffer, 'blobs-rejected'))).toEqual([`${bad}.png`]);
    expect(logs.join('\n')).toMatch(/refused blob [0-9a-f]+ \(HTTP 422\)/);
  });

  it('keeps a blob for later when control is busy or the token is refused', async () => {
    const buffer = mkdtempSync(path.join(tmpdir(), 'agent-blob-'));
    const sha = shaOf('x');
    let status = 429;
    const fake = (async () => new Response(null, { status })) as unknown as typeof fetch;
    const up = new BlobUploader(buffer, 'http://control', 'tok', fake);
    up.put(sha, Buffer.from('x'));
    await up.drain();
    expect(up.pending).toBe(1);
    status = 401;
    await up.drain();
    expect(up.pending).toBe(1);
    expect(up.refused).toBe(0);
  });

  it('gives up on an upload that hangs and still uploads the blobs after it', async () => {
    const buffer = mkdtempSync(path.join(tmpdir(), 'agent-blob-'));
    // The hanging blob is the one the pass reaches first (readdir order is name order here).
    const [hung, fine] = [shaOf('hung'), shaOf('fine')].sort() as [string, string];
    const bytesOf = { [shaOf('hung')]: 'hung', [shaOf('fine')]: 'fine' };
    const stored: string[] = [];
    const fake = ((url: string, init: RequestInit) => {
      if (url.endsWith(hung)) return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
      stored.push(url.slice(-64));
      return Promise.resolve(new Response(null, { status: 201 }));
    }) as unknown as typeof fetch;
    const up = new BlobUploader(buffer, 'http://control', 'tok', fake, () => {}, { uploadTimeoutMs: 50 });
    // Written straight to disk, so both wait for the same pass.
    up.store(hung, Buffer.from(bytesOf[hung] as string));
    up.store(fine, Buffer.from(bytesOf[fine] as string));
    await up.drain();
    expect(stored).toEqual([fine]);
    expect(up.pending).toBe(1);
    expect(up.lastError).toMatch(/timed out/);
  });

  it('retries a pass that left blobs behind on its own', async () => {
    const buffer = mkdtempSync(path.join(tmpdir(), 'agent-blob-'));
    let calls = 0;
    const fake = (async () => new Response(null, { status: ++calls === 1 ? 503 : 201 })) as unknown as typeof fetch;
    const up = new BlobUploader(buffer, 'http://control', 'tok', fake, () => {}, { retryMs: 20 });
    up.put(shaOf('later'), Buffer.from('later'));
    await vi.waitFor(() => expect(up.pending).toBe(0));
    expect(calls).toBe(2);
  });

  it('never uploads a blob whose bytes on disk no longer match its hash, and rewrites it on the next put', async () => {
    const buffer = mkdtempSync(path.join(tmpdir(), 'agent-blob-'));
    const sha = shaOf('whole picture');
    const bodies: string[] = [];
    const fake = (async (_url: string, init: RequestInit) => {
      bodies.push(Buffer.from(init.body as Uint8Array).toString());
      return new Response(null, { status: 201 });
    }) as unknown as typeof fetch;
    const up = new BlobUploader(buffer, 'http://control', 'tok', fake);
    writeFileSync(path.join(buffer, 'blobs', `${sha}.png`), 'whole pic'); // torn by a crash
    up.put(sha, Buffer.from('whole picture'));
    await up.drain();
    expect(bodies).toEqual(['whole picture']);
    expect(readdirSync(path.join(buffer, 'blobs'))).toEqual([]);
  });

  it('bounds a final drain', async () => {
    const buffer = mkdtempSync(path.join(tmpdir(), 'agent-blob-'));
    const fake = (() => new Promise(() => {})) as unknown as typeof fetch;
    const up = new BlobUploader(buffer, 'http://control', 'tok', fake, () => {}, { uploadTimeoutMs: 60_000 });
    up.store(shaOf('a'), Buffer.from('a'));
    const t0 = Date.now();
    expect(await up.drainWithin(50)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
