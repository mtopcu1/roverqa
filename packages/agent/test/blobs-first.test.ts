// A stream's first record names its screenshot by hash, and control hands the record on as soon as it has it. So the
// order on the way to control is: the blob, then the record that names it.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BlobUploader } from '../src/transport/blobs.js';
import { FramesAfterBlobs } from '../src/transport/blobs-first.js';
import type { DurableType, PayloadOf } from '../src/transport/outbox.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const png = (text: string) => {
  const bytes = Buffer.from(text);
  return { bytes, sha: createHash('sha256').update(bytes).digest('hex') };
};
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const status = (detail: string): PayloadOf<'job.status'> => ({ job_id: 'job_first0001', status: 'running', detail });

/** The agent's blob uploader and frame queue against a control whose blob uploads the test lets through one by one. */
function wire(o: { patienceMs?: number; fetch?: typeof fetch } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'roverqa-blobs-first-'));
  dirs.push(dir);
  /** What reached control, in order: `blob <sha>` once its upload was answered, `frame <detail>` once it was sent. */
  const arrived: string[] = [];
  const held: { sha: string; answer(): void }[] = [];
  const upload: typeof fetch = (url) =>
    new Promise((resolve) => {
      const sha = String(url).split('/').at(-1) as string;
      held.push({
        sha,
        answer: () => {
          arrived.push(`blob ${sha}`);
          resolve(new Response(null, { status: 204 }));
        },
      });
    });
  const blobs = new BlobUploader(dir, 'http://control.test', 'token', o.fetch ?? upload);
  const frames = new FramesAfterBlobs(
    blobs,
    <T extends DurableType>(_type: T, payload: PayloadOf<T>) => {
      arrived.push(`frame ${(payload as PayloadOf<'job.status'>).detail}`);
    },
    o.patienceMs === undefined ? {} : { patienceMs: o.patienceMs },
  );
  return { blobs, frames, arrived, held };
}

describe('a stream’s first record waits for its blob upload', () => {
  it('the record is not sent while the upload of its blob runs, and goes out once control has the blob', async () => {
    const w = wire();
    const shot = png('the screenshot of the first record');
    w.blobs.put(shot.sha, shot.bytes);
    w.frames.send('job.status', status('record 0'));
    await tick();
    expect(w.held.map((h) => h.sha)).toEqual([shot.sha]);
    expect(w.arrived).toEqual([]);

    w.held[0]?.answer();
    await w.frames.settled();
    expect(w.arrived).toEqual([`blob ${shot.sha}`, 'frame record 0']);
  });

  it('frames keep the order they were written in, also the ones written while another waits', async () => {
    const w = wire();
    const shot = png('first');
    w.blobs.put(shot.sha, shot.bytes);
    w.frames.send('job.status', status('record 0'));
    w.frames.send('job.status', status('record 1'));
    await tick();
    w.held[0]?.answer();
    w.frames.send('job.status', status('record 2'));
    await w.frames.settled();
    expect(w.arrived).toEqual([`blob ${shot.sha}`, 'frame record 0', 'frame record 1', 'frame record 2']);
  });

  it('a blob put while another uploads is waited for too', async () => {
    const w = wire();
    const [a, b] = [png('a'), png('b')];
    w.blobs.put(a.sha, a.bytes);
    await tick();
    w.blobs.put(b.sha, b.bytes);
    w.frames.send('job.status', status('names b'));
    w.held[0]?.answer();
    await tick();
    expect(w.arrived).toEqual([`blob ${a.sha}`]);
    w.held.find((h) => h.sha === b.sha)?.answer();
    await w.frames.settled();
    expect(w.arrived).toEqual([`blob ${a.sha}`, `blob ${b.sha}`, 'frame names b']);
  });

  it('with no upload running a frame goes out at once', () => {
    const w = wire();
    w.frames.send('job.status', status('no blob'));
    expect(w.arrived).toEqual(['frame no blob']);
  });

  it('an unreachable control does not hold the frames back: the blob stays for a later pass, the frame goes to the outbox', async () => {
    const w = wire({
      fetch: () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })),
    });
    const shot = png('offline');
    w.blobs.put(shot.sha, shot.bytes);
    w.frames.send('job.status', status('record 0'));
    await w.frames.settled();
    expect(w.arrived).toEqual(['frame record 0']);
    expect(w.blobs.lastError).toMatch(/fetch failed/);
  });

  it('a stuck upload holds a frame back only for the patience it was given', async () => {
    const w = wire({ patienceMs: 30 });
    const shot = png('stuck');
    w.blobs.put(shot.sha, shot.bytes);
    w.frames.send('job.status', status('record 0'));
    await w.frames.settled();
    expect(w.arrived).toEqual(['frame record 0']);
    w.held[0]?.answer();
  });
});
