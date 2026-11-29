// The session's suspect reporter on its own: no browser, no vision. It fills in the ids and the time, masks every
// text a report carries, and sends one frame per report.
import type { SuspectReport } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { type SuspectDraft, SuspectReporter } from '../src/host/suspects.js';
import { sessionContext } from './helpers/fixtures.js';

const VALUE = 's3cret-pass';

function make() {
  const sent: { type: string; payload: unknown }[] = [];
  const ctx = { ...sessionContext(), credentials: [{ name: 'demo-user', value: VALUE }] };
  const reporter = new SuspectReporter(ctx, { sendDurable: (type, payload) => void sent.push({ type, payload }) });
  return { ctx, reporter, sent };
}

const draft = (over: Partial<SuspectDraft> = {}): SuspectDraft => ({
  step_id: 'stp_test0001',
  screen_id: null,
  title: `Login echoes ${VALUE}`,
  severity: 'S3',
  expected: 'The password stays hidden.',
  actual: `The banner shows ${VALUE}.`,
  reported_steps: `Type ${VALUE} and press Sign in`,
  symptom_check: `Does the banner show ${VALUE}?`,
  evidence: [{ kind: 'step', step_id: 'stp_test0001', caption: 'Step that led here' }],
  gate: {
    act: {
      step_id: 'stp_test0001',
      verification: { status: 'verified', note: `typed ${VALUE}`, method: 'pixel_diff' } as never,
    },
    symptom: { question: 'q', answer: 'yes', explanation: `The banner reads ${VALUE}.`, image: null as never },
  },
  ...over,
});

describe('suspect reporter', () => {
  it('sends one frame with the session ids, a time and no credential value in any text', () => {
    const { ctx, reporter, sent } = make();
    const id = reporter.send(draft());
    expect(sent).toHaveLength(1);
    expect(sent[0]!.type).toBe('finding.suspect');
    const s = (sent[0]!.payload as { suspect: SuspectReport }).suspect;
    expect(s).toMatchObject({ finding_id: id, project_id: ctx.projectId, job_id: ctx.jobId, session_id: ctx.sessionId });
    expect(Number.isNaN(Date.parse(s.reported_at))).toBe(false);
    expect(JSON.stringify(s)).not.toContain(VALUE);
    expect(s.title).toBe('Login echoes {{cred:demo-user}}');
    expect(s.gate?.symptom?.explanation).toBe('The banner reads {{cred:demo-user}}.');
    expect(s.gate?.act?.verification.note).toBe('typed {{cred:demo-user}}');
  });

  it('keeps an id the caller already handed out, and leaves out what the report does not say', () => {
    const { reporter, sent } = make();
    const { gate: _g, ...noGate } = draft();
    expect(reporter.send({ ...noGate, finding_id: 'fnd_given0001' })).toBe('fnd_given0001');
    const s = (sent[0]!.payload as { suspect: SuspectReport }).suspect;
    expect(s.finding_id).toBe('fnd_given0001');
    expect('gate' in s).toBe(false);
    expect('symptom_kind' in s).toBe(false);
    expect('kind' in s).toBe(false);
  });

  it('masks a value of any length in the brain text, but only longer ones in the gate answers', () => {
    const { reporter, sent } = make();
    const short = new SuspectReporter(
      { ...sessionContext(), credentials: [{ name: 'pin', value: '42' }] },
      { sendDurable: (type, payload) => void sent.push({ type, payload }) },
    );
    expect(reporter.mask(`a ${VALUE}`)).toBe('a {{cred:demo-user}}');
    short.send(
      draft({
        title: 'PIN 42 shown',
        gate: { act: null, symptom: { question: 'q', answer: 'yes', explanation: 'Shows 42 items', image: null as never } },
      }),
    );
    const s = (sent[0]!.payload as { suspect: SuspectReport }).suspect;
    expect(s.title).toBe('PIN {{cred:pin}} shown');
    expect(s.gate?.symptom?.explanation).toBe('Shows 42 items');
  });
});
