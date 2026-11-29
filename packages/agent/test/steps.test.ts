import { type ActVerification, Step, UsageRecord } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { type ActRecord, type Shot, STEP_HISTORY, type StepFrame, StepRecorder } from '../src/host/steps.js';
import { sessionContext } from './helpers/fixtures.js';

const shot = (n: number): Shot => ({
  png: Buffer.from(`frame-${n}`),
  ref: { sha256: String(n).repeat(64).slice(0, 64), mime: 'image/png', width: 10, height: 10, masked: false },
});

/** A finished look: no texts, nothing measured. */
const frame = (): StepFrame => ({
  tool: 'look',
  instruction: null,
  brainThought: null,
  timings: { actMs: null, screenshotMs: 0, describeMs: null, identifyMs: null },
  substeps: [],
  before: null,
  after: shot(1).ref,
  atCapture: { screen_id: null, name: null, is_new: true, method: 'new', similarity: null },
  result: { status: 'ok', summary: null, error: null, verification: null },
});

const verification = { outcome: 'changed', verified: true, method: 'pixel', retried: false } as unknown as ActVerification;

const act = (stepId: string, extra: Partial<ActRecord> = {}): ActRecord => ({
  stepId,
  verification,
  targetRect: null,
  before: shot(1),
  after: shot(2),
  instruction: 'click Save',
  screenName: 'Settings',
  ...extra,
});

describe('StepRecorder', () => {
  it('numbers steps from 1 and times the brain from the previous tool call', () => {
    const r = new StepRecorder(sessionContext());
    expect(r.started).toBe(0);
    const first = r.begin(null, 1_000);
    const second = r.begin(400, 1_000);
    expect([first.seq, second.seq, r.started]).toEqual([1, 2, 2]);
    expect(first.brainMs).toBeNull();
    expect(second.brainMs).toBe(600);
    expect(first.id).not.toBe(second.id);
    // A clock that went backwards never gives a negative think time.
    expect(r.begin(2_000, 1_000).brainMs).toBe(0);
  });

  it('adds usage records to the step and sums their tokens', () => {
    const r = new StepRecorder(sessionContext());
    const d = r.begin(null);
    r.usage(d, 'describe', { input: 10, output: 2 }, 4);
    r.usage(d, 'plan', { input: 5, output: 1 }, 6, 3);
    expect(d.visionTokens).toEqual({ input: 15, output: 3, calls: 4 });
    expect(d.usage.map((u) => UsageRecord.parse(u))).toMatchObject([
      { purpose: 'describe', step_id: d.id, image_count: 1, session_id: sessionContext().sessionId },
      { purpose: 'plan', step_id: d.id, image_count: 3 },
    ]);
  });

  it('puts waiting counters on the next finished step, sorted, then starts again from none', () => {
    const r = new StepRecorder(sessionContext());
    r.count('grace_used');
    r.count('describe_calls', 2);
    r.count('ignored', 0);
    expect(r.pendingCounters).toEqual({ grace_used: 1, describe_calls: 2 });
    const step = r.finish(r.begin(null), frame());
    expect(Step.parse(step).result.counters).toEqual({ describe_calls: 2, grace_used: 1 });
    expect(Object.keys(step.result.counters ?? {})).toEqual(['describe_calls', 'grace_used']);
    expect(r.pendingCounters).toEqual({});
    expect(r.finish(r.begin(null), frame()).result.counters).toBeUndefined();
  });

  it('masks what the agent wrote at any length and what the app said from 4 characters', () => {
    const r = new StepRecorder({ ...sessionContext(), credentials: [{ name: 'pin', value: '42' }] });
    const step = r.finish(r.begin(null), {
      ...frame(),
      instruction: 'type 42',
      brainThought: 'the PIN is 42',
      result: { ...frame().result, summary: 'page shows 42' },
    });
    expect([step.instruction, step.brain_thought, step.result.summary]).toEqual([
      'type {{cred:pin}}',
      'the PIN is {{cred:pin}}',
      'page shows 42',
    ]);
  });

  it('has no latest step until one has finished and a screen was seen', () => {
    const r = new StepRecorder(sessionContext());
    expect(r.latest()).toBeNull();
    expect(() => r.requireLastStepId()).toThrow(/no step/);
    r.saw(shot(1));
    expect(r.latest()).toBeNull();
    const { id } = r.finish(r.begin(null), frame());
    expect(r.latest()).toEqual({ stepId: id, shot: shot(1) });
    expect(r.requireLastStepId()).toBe(id);
    r.saw(shot(2));
    expect(r.latest()?.shot.ref).toEqual(shot(2).ref);
  });

  it('keeps the last act and puts acts and scrolls in the walk-back history, oldest first', () => {
    const r = new StepRecorder(sessionContext());
    r.recordAct(act('step_a'), 'screen_1');
    r.recordScroll({ stepId: 'step_b', instruction: 'scroll down', before: shot(2), after: shot(3), screenId: 'screen_1' });
    expect(r.lastAct?.stepId).toBe('step_a');
    expect(r.history.map((h) => [h.stepId, h.verification === null, h.screenId])).toEqual([
      ['step_a', false, 'screen_1'],
      ['step_b', true, 'screen_1'],
    ]);
    expect(r.history[0]).toMatchObject({ instruction: 'click Save', before: shot(1), after: shot(2) });
  });

  it(`keeps only the latest ${STEP_HISTORY} steps`, () => {
    const r = new StepRecorder(sessionContext());
    for (let i = 0; i < STEP_HISTORY + 5; i++) r.recordAct(act(`step_${i}`), null);
    expect(r.history).toHaveLength(STEP_HISTORY);
    expect(r.history[0]?.stepId).toBe('step_5');
    expect(r.lastAct?.stepId).toBe(`step_${STEP_HISTORY + 4}`);
  });

  it('picks a timed act only for an ignored or unanswered first try on the reported step', () => {
    const timed = (reaction: string, firstTry: Shot | null = shot(9)) =>
      act('step_a', {
        verification: { ...verification, response: { reaction, response_ms: null, grace_ms: 500 } } as unknown as ActVerification,
        ...(firstTry ? { firstTry } : {}),
      });
    const r = new StepRecorder(sessionContext());
    expect(r.timedAct('step_a')).toBeNull();
    r.recordAct(timed('second_click'), null);
    expect(r.timedAct('step_a')).toMatchObject({ act: { stepId: 'step_a' }, firstTry: shot(9), response: { reaction: 'second_click' } });
    expect(r.timedAct('step_b')).toBeNull();
    r.recordAct(timed('none'), null);
    expect(r.timedAct('step_a')?.response.reaction).toBe('none');
    r.recordAct(timed('within_grace'), null);
    expect(r.timedAct('step_a')).toBeNull();
    r.recordAct(timed('none', null), null);
    expect(r.timedAct('step_a')).toBeNull();
  });
});
