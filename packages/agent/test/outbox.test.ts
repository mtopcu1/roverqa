import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AgentMessage } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { DurableOutbox } from '../src/transport/outbox.js';

const dir = () => mkdtempSync(path.join(tmpdir(), 'outbox-'));

describe('durable outbox', () => {
  it('assigns gapless seqs, validates frames and survives a restart', () => {
    const d = dir();
    const a = new DurableOutbox(d);
    const f1 = a.enqueue('job.accepted', { job_id: 'job_test0001' });
    const f2 = a.enqueue('job.status', { job_id: 'job_test0001', status: 'running', detail: null });
    expect([f1.seq, f2.seq]).toEqual([1, 2]);
    expect(AgentMessage.parse(f2)).toEqual(f2);
    expect(() => a.enqueue('job.accepted', { job_id: 'not-an-id' })).toThrow();

    const b = new DurableOutbox(d);
    expect(b.pending().map((f) => f.seq)).toEqual([1, 2]);
    expect(b.enqueue('job.accepted', { job_id: 'job_test0002' }).seq).toBe(3);
  });

  it('drops acked frames, compacts the file and keeps resume state', () => {
    const d = dir();
    const a = new DurableOutbox(d);
    for (let i = 0; i < 3; i++) a.enqueue('job.accepted', { job_id: 'job_test0001' });
    a.ack(2);
    expect(a.pending().map((f) => f.seq)).toEqual([3]);
    a.setControlSeq(7);
    a.setIdentity('agt_mock0001', 'rt-1');
    a.ack(3);
    expect(readFileSync(path.join(d, 'outbox.jsonl'), 'utf8')).toBe('');
    const b = new DurableOutbox(d);
    expect(b.pendingCount).toBe(0);
    expect(b.snapshot).toMatchObject({ next_seq: 4, acked_seq: 3, last_control_seq: 7, agent_id: 'agt_mock0001', resume_token: 'rt-1' });
  });

  it('ignores a torn last line after a crash', () => {
    const d = dir();
    const a = new DurableOutbox(d);
    a.enqueue('job.accepted', { job_id: 'job_test0001' });
    appendFileSync(path.join(d, 'outbox.jsonl'), '{"v":1,"id":"x","se');
    const b = new DurableOutbox(d);
    expect(b.pending().map((f) => f.seq)).toEqual([1]);
    expect(b.enqueue('job.accepted', { job_id: 'job_test0001' }).seq).toBe(2);
  });

  it('cuts a torn tail off at load, so frames written after it survive the next restart', () => {
    const d = dir();
    const a = new DurableOutbox(d);
    a.enqueue('job.accepted', { job_id: 'job_test0001' });
    appendFileSync(path.join(d, 'outbox.jsonl'), '{"v":1,"id":"x","se');
    const b = new DurableOutbox(d);
    b.enqueue('job.status', { job_id: 'job_test0001', status: 'running', detail: null });
    b.enqueue('job.status', { job_id: 'job_test0001', status: 'completed', detail: null });
    const c = new DurableOutbox(d);
    expect(c.pending().map((f) => f.seq)).toEqual([1, 2, 3]);
    expect(c.enqueue('job.accepted', { job_id: 'job_test0002' }).seq).toBe(4);
  });

  it('drops a line that is JSON but not a protocol frame, says so, and replays the frames around it', () => {
    const d = dir();
    const a = new DurableOutbox(d);
    a.enqueue('job.accepted', { job_id: 'job_test0001' });
    a.enqueue('job.accepted', { job_id: 'job_test0002' });
    const log = path.join(d, 'outbox.jsonl');
    const [first, second] = readFileSync(log, 'utf8').trim().split('\n');
    const bad = JSON.stringify({ v: 1, id: 'x', ts: 'later', seq: 5, type: 'job.accepted', payload: {} });
    writeFileSync(log, `${first}\n${bad}\n${second}\n`);
    const logs: string[] = [];
    const b = new DurableOutbox(d, (m) => logs.push(m));
    expect(b.pending().map((f) => f.seq)).toEqual([1, 2]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/not a valid protocol frame/);
    // The dropped frame's seq is not handed out again.
    expect(b.enqueue('job.accepted', { job_id: 'job_test0003' }).seq).toBe(6);
  });

  it('keeps a last frame that lost only its newline, and appends the next one on its own line', () => {
    const d = dir();
    const a = new DurableOutbox(d);
    a.enqueue('job.accepted', { job_id: 'job_test0001' });
    const log = path.join(d, 'outbox.jsonl');
    writeFileSync(log, readFileSync(log, 'utf8').replace(/\n$/, ''));
    new DurableOutbox(d).enqueue('job.accepted', { job_id: 'job_test0002' });
    expect(new DurableOutbox(d).pending().map((f) => f.seq)).toEqual([1, 2]);
  });

  it('numbers new frames after the last seq control has, when the buffer was wiped', () => {
    const d = dir();
    const logs: string[] = [];
    const a = new DurableOutbox(d, (m) => logs.push(m));
    a.enqueue('job.accepted', { job_id: 'job_test0001' });
    a.resumeFrom(50);
    expect(a.pending().map((f) => f.seq)).toEqual([51]);
    expect(a.enqueue('job.accepted', { job_id: 'job_test0002' }).seq).toBe(52);
    expect(logs.join('\n')).toMatch(/control already has seq 50/);
    const b = new DurableOutbox(d);
    expect(b.pending().map((f) => f.seq)).toEqual([51, 52]);
    expect(b.enqueue('job.accepted', { job_id: 'job_test0003' }).seq).toBe(53);
  });

  it('on a normal resume, drops only what control has and keeps the numbering', () => {
    const a = new DurableOutbox(dir());
    for (let i = 0; i < 3; i++) a.enqueue('job.accepted', { job_id: 'job_test0001' });
    a.resumeFrom(2);
    expect(a.pending().map((f) => f.seq)).toEqual([3]);
    expect(a.enqueue('job.accepted', { job_id: 'job_test0001' }).seq).toBe(4);
  });

  it('drops waiting frames of a type control does not take and renumbers the rest gaplessly, across a restart', () => {
    const d = dir();
    const a = new DurableOutbox(d);
    a.enqueue('job.accepted', { job_id: 'job_test0001' });
    a.enqueue('job.status', { job_id: 'job_test0001', status: 'running', detail: null });
    a.enqueue('job.accepted', { job_id: 'job_test0002' });
    a.enqueue('job.status', { job_id: 'job_test0002', status: 'running', detail: null });
    a.resumeFrom(1);
    expect(a.dropWaiting((f) => f.type === 'job.status')).toEqual(['job.status', 'job.status']);
    expect(a.pending().map((f) => [f.seq, f.type])).toEqual([[2, 'job.accepted']]);
    expect(a.dropWaiting(() => false)).toEqual([]);
    expect(a.enqueue('job.accepted', { job_id: 'job_test0003' }).seq).toBe(3);
    const b = new DurableOutbox(d);
    expect(b.pending().map((f) => f.seq)).toEqual([2, 3]);
    expect(b.enqueue('job.accepted', { job_id: 'job_test0004' }).seq).toBe(4);
  });
});
