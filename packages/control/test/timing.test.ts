// Slow response and no reaction in control: the gate, the repro measurement, the 2-of-3 rule, dedupe text, labels,
// the issue's response-time section and the captioned frames (docs/findings.md#slow-response-and-no-reaction).
import type { Finding, FindingTiming, ResponseTiming, SuspectGate } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { migrate, openDb } from '../src/db/migrate.js';
import { evaluateGate } from '../src/findings/gate.js';
import {
  confirmNeed,
  responseCheck,
  roundSignals,
  seconds,
  stopReason,
  TIMING_CONFIRM_MIN,
  timingDedupeText,
} from '../src/findings/timing.js';
import {
  buildEvidence,
  emptyContext,
  issueBody,
  issueLabels,
  labelColor,
  labelDescription,
  responseSection,
} from '../src/github/evidence.js';
import { fixtures } from './helpers/env.js';

const b = fixtures();
const filed = b.findings.find((x) => x.status === 'filed')!;
const image = filed.repro_path.find((s) => s.expected_after)?.expected_after ?? b.steps[0]!.screenshot_after;
const other = b.steps.map((s) => s.screenshot_after).find((x) => x.sha256 !== image.sha256)!;
const third = b.steps.map((s) => s.screenshot_after).find((x) => x.sha256 !== image.sha256 && x.sha256 !== other.sha256)!;

const discovery = (over: Partial<ResponseTiming> = {}): ResponseTiming => ({
  reaction: 'within_grace',
  response_ms: 1800,
  grace_used: true,
  grace_ms: 3000,
  check_ms: 250,
  slow_response_ms: 1000,
  ...over,
});
const timing = (over: Partial<ResponseTiming> = {}): FindingTiming => ({
  element: 'Open details',
  screen_name: 'Tasks',
  discovery: discovery(over),
});

function finding(kind: Finding['kind'], t: FindingTiming | null, over: Partial<Finding> = {}): Finding {
  return { ...filed, kind, timing: t, repro_analysis: null, repro_attempts: [], ...over };
}

const attempt = (i: number, ms: number | null, outcome: 'reproduced' | 'not_reproduced'): Finding['repro_attempts'][number] => ({
  id: `rep_timing0000${i}`,
  job_id: filed.repro_attempts[0]?.job_id ?? 'job_timing00001',
  started_at: '2026-01-01T00:00:00.000Z',
  ended_at: '2026-01-01T00:00:05.000Z',
  outcome,
  failed_at_step: null,
  vision_check: null,
  index: i,
  response: { response_ms: ms, grace_ms: 3000, check_ms: 250 },
});

describe('gate: no reaction', () => {
  const symptom: SuspectGate['symptom'] = { question: 'Did anything change?', answer: 'yes', explanation: 'no', image };
  const act = (response: ResponseTiming | null): SuspectGate['act'] => ({
    step_id: b.steps[0]!.id,
    verification: { outcome: 'inert', verified: false, method: 'pixel', retried: true, note: 'nothing changed', response },
  });

  it('passes an unverified act when nothing changed for the grace period, also after a second click', () => {
    const a = act(discovery({ reaction: 'none', response_ms: null }));
    const g = evaluateGate({ act: a, symptom });
    expect(g.passed).toBe(true);
    // The passed gate keeps the act it judged (the finding shows it).
    expect(g.act).toEqual(a);
  });

  it('still rejects other unverified acts (a missed click)', () => {
    const missed = evaluateGate({ act: act(null), symptom });
    expect(missed.passed).toBe(false);
    expect(missed.reason).toBe(
      `the act in step ${b.steps[0]!.id} was not verified (inert, pixel, after a retry: nothing changed); likely a missed click`,
    );
    expect(evaluateGate({ act: act(discovery({ reaction: 'retry_elsewhere', response_ms: null })), symptom }).passed).toBe(false);
  });
});

describe('repro measurement and confirmation', () => {
  it('measures the trigger for slow response, no reaction and an ignored first click', () => {
    expect(responseCheck(finding('slow_response', timing()))).toEqual({
      kind: 'slow_response',
      grace_ms: 3000,
      check_ms: 250,
      slow_response_ms: 1000,
    });
    expect(responseCheck(finding('no_reaction', timing({ reaction: 'none', response_ms: null })))?.kind).toBe('no_reaction');
    expect(responseCheck(finding(undefined, timing({ reaction: 'second_click', response_ms: null })))?.kind).toBe('first_click');
    expect(responseCheck(finding(undefined, null))).toBeNull();
    expect(responseCheck(finding(undefined, timing({ reaction: 'immediate' })))).toBeNull();
  });

  it('needs 2 of 3 replays for timing kinds, the policy minimum for bugs', () => {
    expect(TIMING_CONFIRM_MIN).toBe(2);
    expect(confirmNeed({ kind: 'slow_response' }, 1, 3)).toBe(2);
    expect(confirmNeed({ kind: 'no_reaction' }, 1, 3)).toBe(2);
    expect(confirmNeed({ kind: 'slow_response' }, 3, 3)).toBe(3);
    // One finished replay can never confirm a timing finding.
    expect(confirmNeed({ kind: 'slow_response' }, 2, 1)).toBe(2);
    expect(confirmNeed({}, 1, 3)).toBe(1);
    expect(confirmNeed({ kind: 'bug' }, 2, 1)).toBe(1);
    // A second-click suspect is a bug decided by measuring: 2 of 3 fresh-app replays, like the timing kinds.
    expect(confirmNeed({ timing: timing({ reaction: 'second_click', response_ms: null }) }, 1, 3)).toBe(2);
    expect(confirmNeed({ timing: timing({ reaction: 'immediate' }) }, 1, 3)).toBe(1);
  });

  it('second click asks for the first-click kind; the host-load limit goes with every measured check', () => {
    const f = finding(undefined, timing({ reaction: 'second_click', response_ms: null }));
    expect(responseCheck(f)).toMatchObject({ kind: 'first_click', grace_ms: 3000 });
    expect(responseCheck(f)).not.toHaveProperty('max_host_load');
    expect(responseCheck(f, 1)).toMatchObject({ kind: 'first_click', max_host_load: 1 });
    expect(responseCheck(finding('no_reaction', timing({ reaction: 'none' })), 0.8)).toMatchObject({
      kind: 'no_reaction',
      max_host_load: 0.8,
    });
  });

  it('stopReason: a conflict on the same replay, or busy replays that could have confirmed, stop the escalation', () => {
    const r = (outcome: 'reproduced' | 'not_reproduced' | 'inconclusive', reason: string | null = null, conflict?: string) => ({
      outcome,
      reason,
      response: { response_ms: null, grace_ms: 3000, check_ms: 250, ...(conflict ? { conflict } : {}) },
    });
    // C: the element simply reacted (normal not_reproduced), or old replays without a conflict: go on.
    expect(stopReason([r('not_reproduced'), r('not_reproduced'), r('not_reproduced')], 2)).toBeNull();
    expect(stopReason([r('inconclusive', 'misclick not ruled out')], 2)).toBeNull();
    expect(stopReason([r('inconclusive', 'x', 'the second click changed the screen, but not into the expected result')], 2)).toBe(
      'the measured response and the vision check of the same replay disagreed in 1 replay',
    );
    // E: host busy counts only when the busy replays could have confirmed.
    const busy = r('inconclusive', 'host busy (load 2.50 per CPU); measured times not counted');
    expect(stopReason([r('reproduced'), busy, r('not_reproduced')], 2)).toMatch(/^host busy: 1 replay measured under high load/);
    expect(stopReason([busy, r('not_reproduced'), r('not_reproduced')], 2)).toBeNull();
    expect(roundSignals([busy, busy])).toEqual({ conflicts: 0, busy: 2 });
  });

  it('roundSignals reads the busy flag of a replay, whatever its reason text says', () => {
    const flagged = {
      outcome: 'inconclusive' as const,
      reason: 'Host was busy',
      response: { response_ms: 1500, grace_ms: 3000, check_ms: 250, host_load: 2.5, host_busy: true },
    };
    expect(roundSignals([flagged])).toEqual({ conflicts: 0, busy: 1 });
    // Flag says not busy: a reason that happens to start with "host busy" doesn't count.
    const notBusy = { ...flagged, reason: 'host busy? no', response: { ...flagged.response, host_busy: false } };
    expect(roundSignals([notBusy])).toEqual({ conflicts: 0, busy: 0 });
    // Only replays that were not counted (inconclusive) are signals: a counted replay's flags change nothing.
    const counted = { ...flagged, response: { ...flagged.response, conflict: 'disagreed' } };
    expect(
      roundSignals([
        { ...counted, outcome: 'reproduced' },
        { ...counted, outcome: 'not_reproduced' },
      ]),
    ).toEqual({
      conflicts: 0,
      busy: 0,
    });
    expect(roundSignals([counted])).toEqual({ conflicts: 1, busy: 1 });
  });

  it('dedupes timing findings by kind and element, not by the measured time', () => {
    expect(timingDedupeText({ kind: 'slow_response', timing: timing() })).toBe('slow_response Open details');
    expect(timingDedupeText({ kind: 'no_reaction', timing: timing() })).toBe('no_reaction Open details');
    expect(timingDedupeText({ kind: 'bug', timing: timing() })).toBeNull();
    expect(timingDedupeText({})).toBeNull();
    expect(seconds(1840)).toBe('1.8 s');
    expect(seconds(null)).toBe('no change');
  });
});

describe('filing', () => {
  it('labels slow response rover:performance and no reaction rover:no-reaction, with the usual labels', () => {
    const slow = issueLabels(['rover'], finding('slow_response', timing()), 'Tasks');
    expect(slow).toEqual(expect.arrayContaining(['rover', `severity:${filed.severity}`, 'area:tasks', 'rover:performance']));
    expect(issueLabels(['rover'], finding('no_reaction', timing({ reaction: 'none' })))).toContain('rover:no-reaction');
    const bug = issueLabels(['rover'], finding(undefined, timing({ reaction: 'second_click' })));
    expect(bug.filter((l) => l === 'rover:performance' || l === 'rover:no-reaction')).toEqual([]);
    expect(labelDescription('rover:performance')).toMatch(/slow/i);
    expect(labelDescription('rover:no-reaction')).toMatch(/grace period/);
    expect(labelColor('rover:performance')).toMatch(/^[0-9a-f]{6}$/);
  });

  it('states the measured times (discovery and each replay), the grace period and the threshold', () => {
    const f = finding('slow_response', timing(), {
      repro_attempts: [attempt(0, 1500, 'reproduced'), attempt(1, 400, 'not_reproduced'), attempt(2, null, 'reproduced')],
    });
    const lines = responseSection(f)!.join('\n');
    expect(lines).toContain('| Discovery | first change after 1800 ms |');
    expect(lines).toContain('| Replay 1 | first change after 1500 ms (reproduced) |');
    expect(lines).toContain('| Replay 2 | first change after 400 ms |');
    expect(lines).toContain('| Replay 3 | no change within 3.0 s (reproduced) |');
    expect(lines).toContain('Grace period 3000 ms, checked every 250 ms; slow from 1000 ms');
    const body = issueBody(f, emptyContext(), [], (p) => p);
    expect(body).toContain('### Response time');
    expect(body.indexOf('### Response time')).toBeGreaterThan(body.indexOf('### Actual'));
    expect(responseSection(finding(undefined, null))).toBeNull();

    const loaded = finding('slow_response', timing({ host_load: 0.25 }), {
      repro_attempts: [
        { ...attempt(0, 1500, 'reproduced'), response: { response_ms: 1500, grace_ms: 3000, check_ms: 250, host_load: 0.42 } },
      ],
    });
    const withLoad = responseSection(loaded)!.join('\n');
    expect(withLoad).toContain('| Discovery | first change after 1800 ms · load 0.25 |');
    expect(withLoad).toContain('| Replay 1 | first change after 1500 ms · load 0.42 (reproduced) |');

    const none = responseSection(finding('no_reaction', timing({ reaction: 'none', response_ms: null })))!.join('\n');
    expect(none).toContain('no change within 3.0 s, also not after a second click');
    expect(none).not.toContain('slow from');
  });

  it('words each measurement as the finding page does', () => {
    const f = finding('no_reaction', timing({ reaction: 'second_click', response_ms: null }), {
      repro_attempts: [attempt(0, null, 'reproduced')],
    });
    expect(responseSection(f)!.slice(3, 5)).toEqual([
      '| Discovery | no change within 3.0 s; a second click worked |',
      '| Replay 1 | no change within 3.0 s (reproduced) |',
    ]);
  });

  it('groups the replays of a layered repro per round, so "Replay 1" is never ambiguous', () => {
    const job = filed.repro_attempts[0]?.job_id ?? 'job_timing00001';
    const f = finding('no_reaction', timing({ reaction: 'none', response_ms: null }), {
      repro_attempts: [attempt(0, null, 'reproduced'), { ...attempt(1, 200, 'not_reproduced'), job_id: 'job_timing00002', index: 0 }],
      repro_analysis: {
        hypotheses: [
          { job_id: job, layer: 'direct', rank: 1, summary: 'The trigger alone' },
          { job_id: 'job_timing00002', layer: 'inferred', rank: 1, summary: 'reload | wait' },
        ],
      } as unknown as Finding['repro_analysis'],
    });
    expect(responseSection(f)!.slice(4, 8)).toEqual([
      '| **Layer 1 · Direct** | |',
      '| Replay 1 | no change within 3.0 s (reproduced) |',
      '| **Layer 3 · Hypothesis 1: reload / wait** | |',
      '| Replay 1 | first change after 200 ms |',
    ]);
  });

  it('commits the three captioned frames and never calls the post-second-click screenshot the first click', () => {
    const step = filed.reported_step_id;
    const f = finding(undefined, timing({ reaction: 'second_click', response_ms: null }), {
      evidence: [
        { kind: 'screenshot', image, step_id: step, caption: 'Before the click' },
        { kind: 'screenshot', image: other, step_id: step, caption: 'After the click, waited 3000 ms: no change' },
        { kind: 'screenshot', image: third, step_id: step, caption: 'After the second click' },
        { kind: 'step', step_id: step!, caption: 'Step that led here (its screenshot is after the second click)' },
      ],
      repro_path: [
        {
          instruction: 'click "Mark as done"',
          transition_id: null,
          expected_screen_id: null,
          trigger: true,
          source_step_id: step,
          actions: [],
          expected_after: third,
        },
      ],
    });
    const plan = buildEvidence(f, () => Buffer.from('png'), emptyContext());
    const frames = plan.images.filter((im) => im.role === 'timing');
    expect(frames.map((im) => im.caption)).toEqual([
      'Before the click',
      'After the click, waited 3000 ms: no change',
      'After the second click',
    ]);
    expect(frames.map((im) => im.path)).toEqual([1, 2, 3].map((n) => `rover/${f.id}/timing-${n}.png`));
    const trigger = plan.images.find((im) => im.role === 'step' && f.repro_path[im.step!]!.trigger);
    expect(trigger?.caption).toContain('(after the second click)');
    const body = issueBody(f, emptyContext(), plan.images, (p) => p);
    expect(body).toContain('| Before the click | After the click, waited 3000 ms: no change | After the second click |');
  });
});

describe('migration 0011', () => {
  it('adds the finding kind, its timing and the replay response', () => {
    const db = openDb(':memory:');
    migrate(db);
    const cols = (t: string) => db.prepare(`PRAGMA table_info(${t})`).all() as { name: string; dflt_value: string | null }[];
    expect(cols('findings').find((c) => c.name === 'kind')?.dflt_value).toBe("'bug'");
    expect(cols('findings').map((c) => c.name)).toContain('timing_json');
    expect(cols('repro_attempts').map((c) => c.name)).toContain('response_json');
  });
});
