// The session's reporter on its own: no browser, no vision. A report is one `report` record on the session's stream,
// at the stream's last input, with every text it carries masked. The reporter sends what it is given: it reads no
// answer and decides nothing.
import { FrameHash, known, type Measurement, newRecordId, type StreamRecord } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { type ReportStream, type Said, SuspectReporter } from '../src/host/suspects.js';
import { imageRefFor } from '../src/image/png.js';
import { SCREENS, sessionContext } from './helpers/fixtures.js';

const VALUE = 's3cret-pass';

function make(o: { input?: boolean; credentials?: { name: string; value: string }[] } = {}) {
  const sent: StreamRecord[] = [];
  const ctx = { ...sessionContext(), credentials: o.credentials ?? [{ name: 'demo-user', value: VALUE }] };
  const input = o.input === false ? null : newRecordId('input');
  const reports: ReportStream = { stream: newRecordId('stream'), lastInputId: () => input, send: (r) => void sent.push(r) };
  return { ctx, reporter: new SuspectReporter(ctx, reports), sent, input, stream: reports.stream };
}

const said: Said = { what: `The banner shows ${VALUE}.`, expected: 'The password stays hidden.' };
const measured = (): Measurement[] => [
  {
    id: newRecordId('measurement'),
    instrument: 'vision_question',
    question: 'Does the banner show the password?',
    frames: [FrameHash.parse(imageRefFor(SCREENS.list).sha256)],
    answer: known('yes', 0.95, 'vision_question'),
  },
];

describe('the reporter', () => {
  it("sends one report record on the stream, at its last input, with the record's id handed back", () => {
    const { reporter, sent, input, stream } = make();
    const id = reporter.record(said, measured());
    expect(sent).toHaveLength(1);
    const r = sent[0]!;
    if (r.type !== 'report') throw new Error(`a ${r.type} record, not a report`);
    expect(r.report).toMatchObject({ id, stream, at_input: input });
    expect(r.report.measurements).toHaveLength(1);
  });

  it('masks a credential value of any length in the words of the report', () => {
    const { reporter, sent } = make();
    reporter.record(said, []);
    const r = sent[0]!;
    if (r.type !== 'report') throw new Error(`a ${r.type} record, not a report`);
    expect(JSON.stringify(r)).not.toContain(VALUE);
    expect(r.report.said).toEqual({ what: 'The banner shows {{cred:demo-user}}.', expected: 'The password stays hidden.' });
    const short = make({ credentials: [{ name: 'pin', value: '42' }] });
    expect(short.reporter.mask('PIN 42 shown')).toBe('PIN {{cred:pin}} shown');
  });

  it('a report before any input was made is no valid record: it goes on as it is, rejected, and its id still comes back', () => {
    const { reporter, sent } = make({ input: false });
    const id = reporter.record(said, []);
    expect(id).not.toBeNull();
    expect(sent).toHaveLength(1);
    const r = sent[0]!;
    if (r.type !== 'rejected') throw new Error(`a ${r.type} record, not a rejection`);
    expect(r.rejected).toMatchObject({ kind: 'report', raw: { id } });
    expect(r.rejected.reason).toContain('at_input');
    expect(JSON.stringify(r)).not.toContain(VALUE);
  });

  it('a session without a stream has nowhere to send a report: nothing is sent, and the caller is told by a null id', () => {
    const ctx = { ...sessionContext(), credentials: [{ name: 'demo-user', value: VALUE }] };
    const reporter = new SuspectReporter(ctx, null);
    expect(reporter.record(said, measured())).toBeNull();
  });
});
