// Records through the durable outbox (transport/records.ts): the records of a stream reach control once and in the
// order they were written, whatever the connection does in between. The records are small hand-made ones.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  type Act,
  checkStreams,
  DURABLE_AGENT_MESSAGES,
  type Input,
  Input as InputSchema,
  measuredReaction,
  newRecordId,
  RECORD_AGENT_FRAMES,
  type StreamId,
  type StreamRecord,
} from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlClient } from '../src/transport/client.js';
import { DurableOutbox, type OutboxIo } from '../src/transport/outbox.js';
import { RecordSender } from '../src/transport/records.js';
import { MockControl } from './helpers/mock-control.js';

const JOB = 'job_test0001';
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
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

const frame = (n: number) => n.toString(16).padStart(64, '0');

/** Input `seq` of a stream: a press between frame `seq` and frame `seq + 1`. */
function input(stream: StreamId, actId: Act['id'], seq: number): Input {
  const one = measuredReaction({ ms: 120, includes_agent_work: false });
  return InputSchema.parse({
    id: newRecordId('input'),
    stream,
    seq,
    act_id: actId,
    kind: 'press',
    target: { said: `option ${seq + 1}` },
    frames: { before: frame(seq), after: frame(seq + 1) },
    reaction: { first: one, settled: one },
    cause: { type: 'brain' },
    environment: { viewport: { w: 1280, h: 720 }, app_instance: 'app-1' },
    acted_at: new Date(Date.UTC(2026, 11, 1, 10, 0, seq)).toISOString(),
  });
}

async function setup(opts: { accepted?: readonly string[]; io?: OutboxIo } = {}) {
  const control = await new MockControl({
    autoAck: false,
    acceptedFrames: opts.accepted ?? [...DURABLE_AGENT_MESSAGES, ...RECORD_AGENT_FRAMES],
  }).start();
  const outbox = new DurableOutbox(mkdtempSync(path.join(tmpdir(), 'agent-rec-')), () => {}, opts.io);
  const client = new ControlClient({
    controlUrl: control.url,
    token: control.token,
    name: 'agent-1',
    platform: 'linux-container',
    outbox,
    heartbeat: hb,
    reconnect: null,
  });
  cleanups.push(async () => {
    await client.close();
    await control.stop();
  });
  const logs: string[] = [];
  const sender = new RecordSender(client, JOB, (m) => void logs.push(m));
  return { control, client, outbox, sender, logs };
}

/** The records control stored, in the order of their frame seq. */
const stored = (control: MockControl): StreamRecord[] =>
  [...control.stored.entries()].sort(([a], [b]) => a - b).flatMap(([, f]) => (f.type === 'stream.record' ? [f.payload.record] : []));

const dropped = async (control: MockControl, client: ControlClient) => {
  const gone = new Promise<void>((r) => client.once('disconnected', () => r()));
  control.dropConnection();
  await gone;
};

describe('the records of a stream through the outbox', () => {
  it('records queued across a dropped connection arrive once and in sequence', async () => {
    const { control, client, sender } = await setup();
    const a = newRecordId('stream');
    const b = newRecordId('stream');
    const actA = newRecordId('act');
    const actB = newRecordId('act');
    await client.connect();
    // Two records reach control; it stores both and acks them, then the connection drops.
    sender.record({ type: 'input', input: input(a, actA, 0) });
    sender.record({ type: 'input', input: input(a, actA, 1) });
    await control.waitFor(() => control.stored.size === 2);
    control.ackNow();
    await dropped(control, client);
    // Written while offline, two streams interleaved (an exploring session and a replay on the same agent).
    sender.record({ type: 'input', input: input(a, actA, 2) });
    sender.record({ type: 'input', input: input(b, actB, 0) });
    sender.record({ type: 'input', input: input(a, actA, 3) });
    sender.record({ type: 'act', act: { id: actA, stream: a, first_seq: 0, last_seq: 3, said: { instruction: 'select four options' } } });
    sender.record({ type: 'input', input: input(b, actB, 1) });
    await client.connect();
    // Control stores them but its ack is lost with a second drop: the agent resends, control keeps one of each.
    await control.waitFor(() => control.stored.size === 7);
    await dropped(control, client);
    sender.record({ type: 'act', act: { id: actB, stream: b, first_seq: 0, last_seq: 1, said: { instruction: 'select two options' } } });
    await client.connect();
    await control.waitFor(() => control.stored.size === 8);

    const records = stored(control);
    const seqs = (stream: StreamId) => records.flatMap((r) => (r.type === 'input' && r.input.stream === stream ? [r.input.seq] : []));
    expect(seqs(a)).toEqual([0, 1, 2, 3]);
    expect(seqs(b)).toEqual([0, 1]);
    // Each record once: the frames control stored have one seq each, and no record is in two of them.
    expect(new Set(records.map((r) => JSON.stringify(r))).size).toBe(records.length);
    // Every act follows its last input, and the streams pass the order rules of the contract.
    expect(checkStreams(records).problems).toEqual([]);
    expect(control.invalid).toEqual([]);
  });

  it('a control that does not take records gets none, and nothing waits for it', async () => {
    const { control, client, outbox, sender } = await setup({ accepted: DURABLE_AGENT_MESSAGES });
    await client.connect();
    const s = newRecordId('stream');
    expect(sender.record({ type: 'input', input: input(s, newRecordId('act'), 0) })).toBe(false);
    expect(outbox.pendingCount).toBe(0);
    expect(control.received.map((f) => f.type)).toEqual(['hello']);
  });

  it('a record that could not be queued leaves a gap record before the next one of its stream', async () => {
    let full = false;
    const lines: string[] = [];
    const io: OutboxIo = {
      append: (_file, data) => {
        if (full) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
        lines.push(data);
      },
      write: () => {
        if (full) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      },
      remove: () => {},
    };
    const { control, client, sender, logs } = await setup({ io });
    await client.connect();
    const s = newRecordId('stream');
    const other = newRecordId('stream');
    const act = newRecordId('act');
    expect(sender.record({ type: 'input', input: input(s, act, 0) })).toBe(true);
    full = true;
    expect(sender.record({ type: 'input', input: input(s, act, 1) })).toBe(false);
    full = false;
    // Another stream is not touched by it.
    sender.record({ type: 'input', input: input(other, newRecordId('act'), 0) });
    sender.record({ type: 'input', input: input(s, act, 2) });
    await control.waitFor(() => control.stored.size === 4);
    const mine = stored(control).filter((r) => r.type !== 'input' || r.input.stream === s);
    expect(mine.map((r) => r.type)).toEqual(['input', 'gap', 'input']);
    const gap = mine[1];
    expect(gap?.type === 'gap' && [gap.gap.stream, gap.gap.after_seq, gap.gap.reason]).toEqual([s, 0, 'gap_in_stream']);
    expect(logs.join('\n')).toContain('could not be queued');
  });
});

describe('the other record frames', () => {
  it('how a job ended and what came of an assignment are durable frames of their own', async () => {
    const { control, client, sender } = await setup();
    await client.connect();
    const assignment = newRecordId('assignment');
    sender.assignmentResult({ assignment_id: assignment, result: { type: 'skipped', reason_code: 'other' } });
    sender.jobOutcome({ type: 'completed' });
    await control.waitFor(() => control.stored.size === 2);
    expect([...control.stored.values()].map((f) => f.type)).toEqual(['assignment.result', 'job.outcome']);
    expect(control.invalid).toEqual([]);
  });
});
