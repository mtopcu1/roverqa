// The outbox on a bad disk: an unreadable state file, a full disk, a write cut off halfway. The frames on disk must
// survive, the agent must start, and a job's last status must still be written when the disk is full.
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { settleJob } from '../src/agent.js';
import type { JobResult } from '../src/job.js';
import { DurableOutbox, type OutboxIo } from '../src/transport/outbox.js';

const dir = () => mkdtempSync(path.join(tmpdir(), 'outbox-disk-'));
const fullDisk = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });

/** A disk that fills up when `full` is set and has room again once the outbox gives back its reserve. */
function disk(opts: { tornWrite?: boolean } = {}) {
  const state = { full: false, reserveFreed: false };
  const io: OutboxIo = {
    append: (file, data) => {
      if (state.full) {
        // A write cut off by the full disk leaves part of the line behind.
        if (opts.tornWrite) appendFileSync(file, data.slice(0, Math.floor(data.length / 2)));
        throw fullDisk();
      }
      appendFileSync(file, data);
    },
    write: (file, data) => {
      if (state.full) throw fullDisk();
      writeFileSync(file, data);
    },
    remove: (file) => {
      rmSync(file, { force: true });
      if (path.basename(file) === 'reserve') {
        state.reserveFreed = true;
        state.full = false;
      }
    },
  };
  return { state, io };
}

function threeFrames(d: string): void {
  const a = new DurableOutbox(d);
  a.enqueue('job.accepted', { job_id: 'job_test0001' });
  a.enqueue('job.status', { job_id: 'job_test0001', status: 'running', detail: null });
  a.enqueue('job.status', { job_id: 'job_test0001', status: 'completed', detail: null });
}

describe('outbox: an unreadable state file', () => {
  it('starts anyway: keeps the frames in the log, numbers on after them and moves the bad file aside', () => {
    const d = dir();
    threeFrames(d);
    writeFileSync(path.join(d, 'state.json'), '{"next_seq": 4, "acked');
    const logs: string[] = [];
    const b = new DurableOutbox(d, (m) => logs.push(m));
    expect(b.pending().map((f) => f.seq)).toEqual([1, 2, 3]);
    expect(b.enqueue('job.accepted', { job_id: 'job_test0002' }).seq).toBe(4);
    expect(logs.join('\n')).toMatch(/state\.json.*unreadable/);
    expect(readdirSync(d).some((f) => f.startsWith('state.json.corrupt-'))).toBe(true);
    // The rebuilt state was written: the next start reads it without a warning.
    const again: string[] = [];
    expect(new DurableOutbox(d, (m) => again.push(m)).pending().map((f) => f.seq)).toEqual([1, 2, 3, 4]);
    expect(again).toEqual([]);
  });

  it.each([
    ['JSON of the wrong shape', '{"next_seq": "4", "acked_seq": 0}'],
    ['JSON null', 'null'],
    ['an array', '[1, 2]'],
    ['an empty file', ''],
  ])('treats %s the same way', (_what, text) => {
    const d = dir();
    threeFrames(d);
    writeFileSync(path.join(d, 'state.json'), text);
    const logs: string[] = [];
    const b = new DurableOutbox(d, (m) => logs.push(m));
    expect(b.pending().map((f) => f.seq)).toEqual([1, 2, 3]);
    expect(b.enqueue('job.accepted', { job_id: 'job_test0002' }).seq).toBe(4);
    expect(logs.join('\n')).toMatch(/unreadable/);
  });

  it('keeps a readable state file with fields it does not know as it is', () => {
    const d = dir();
    threeFrames(d);
    const file = path.join(d, 'state.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), later_field: true }));
    const logs: string[] = [];
    const b = new DurableOutbox(d, (m) => logs.push(m));
    expect(b.snapshot.next_seq).toBe(4);
    expect(logs).toEqual([]);
  });
});

describe('outbox: a full disk', () => {
  it('refuses an ordinary frame with a clear error, but writes a job status from the reserve', () => {
    const d = dir();
    const { state, io } = disk();
    const logs: string[] = [];
    const a = new DurableOutbox(d, (m) => logs.push(m), io);
    a.enqueue('job.accepted', { job_id: 'job_test0001' });
    state.full = true;

    expect(() => a.enqueue('job.status', { job_id: 'job_test0001', status: 'running', detail: null })).not.toThrow();
    expect(state.reserveFreed).toBe(true);
    expect(logs.join('\n')).toMatch(/disk full.*reserve/);

    // The reserve is spent: the next frame fails with the reason, and its seq is not used.
    state.full = true;
    expect(() => a.enqueue('job.accepted', { job_id: 'job_test0002' })).toThrow(/agent disk full: .*outbox\.jsonl/);
    expect(a.pending().map((f) => f.seq)).toEqual([1, 2]);

    // What reached the disk is what a restart sends.
    const b = new DurableOutbox(d);
    expect(b.pending().map((f) => [f.seq, f.type])).toEqual([
      [1, 'job.accepted'],
      [2, 'job.status'],
    ]);
  });

  it('a frame other than a job status leaves the reserve alone', () => {
    const d = dir();
    const { state, io } = disk();
    const a = new DurableOutbox(d, () => {}, io);
    state.full = true;
    expect(() => a.enqueue('job.accepted', { job_id: 'job_test0001' })).toThrow(/agent disk full/);
    expect(state.reserveFreed).toBe(false);
    expect(existsSync(path.join(d, 'reserve'))).toBe(true);
  });

  it('a status written after a line cut off halfway still reads back after a restart', () => {
    const d = dir();
    const { state, io } = disk({ tornWrite: true });
    const a = new DurableOutbox(d, () => {}, io);
    a.enqueue('job.accepted', { job_id: 'job_test0001' });
    state.full = true;
    a.enqueue('job.status', { job_id: 'job_test0001', status: 'failed', detail: 'agent disk full' });
    const b = new DurableOutbox(d);
    expect(b.pending().map((f) => [f.seq, f.type])).toEqual([
      [1, 'job.accepted'],
      [2, 'job.status'],
    ]);
  });

  it('an ack or a state save that hits a full disk is logged, not thrown: the state is rebuilt from the log', () => {
    const d = dir();
    const { state, io } = disk();
    const logs: string[] = [];
    const a = new DurableOutbox(d, (m) => logs.push(m), io);
    a.enqueue('job.accepted', { job_id: 'job_test0001' });
    a.enqueue('job.accepted', { job_id: 'job_test0002' });
    state.full = true;
    expect(() => a.ack(2)).not.toThrow();
    expect(() => a.setControlSeq(3)).not.toThrow();
    expect(() => a.setIdentity('agt_mock0001', 'rt-1')).not.toThrow();
    expect(a.pendingCount).toBe(0);
    expect(logs.join('\n')).toMatch(/could not save/);
    // No temp file is left behind to fill the disk further.
    expect(readdirSync(d).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    // After a restart the frames control already has are sent again; control drops them by seq.
    state.full = false;
    expect(new DurableOutbox(d, () => {}, io).pending().map((f) => f.seq)).toEqual([1, 2]);
  });

  it('puts the reserve back once there is room again', () => {
    const d = dir();
    const { state, io } = disk();
    const a = new DurableOutbox(d, () => {}, io);
    state.full = true;
    a.enqueue('job.status', { job_id: 'job_test0001', status: 'failed', detail: 'agent disk full' });
    expect(existsSync(path.join(d, 'reserve'))).toBe(false);
    a.ack(1);
    expect(existsSync(path.join(d, 'reserve'))).toBe(true);
  });

  it('a job that dies on the full disk still ends failed with the reason, written from the reserve', async () => {
    const d = dir();
    const { state, io } = disk();
    const outbox = new DurableOutbox(d, () => {}, io);
    outbox.enqueue('job.accepted', { job_id: 'job_test0001' });
    state.full = true;
    // The job's next frame fails on the full disk: the run throws, and settleJob reports the job failed.
    const run = Promise.resolve().then((): JobResult => {
      outbox.enqueue('job.accepted', { job_id: 'job_test0001' });
      throw new Error('the frame above should have failed');
    });
    const result = await settleJob(run, 'job_test0001', {
      send: (payload) => outbox.enqueue('job.status', payload),
      log: () => {},
    });
    expect(result).toMatchObject({ status: 'failed', detail: expect.stringMatching(/agent disk full/) });
    const last = new DurableOutbox(d).pending().at(-1)!;
    expect(last).toMatchObject({ type: 'job.status', payload: { status: 'failed', detail: expect.stringMatching(/agent disk full/) } });
  });
});
