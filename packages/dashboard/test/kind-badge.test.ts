// Slow response / no reaction in the dashboard: the kind badge and the measured times on the finding page.
import type { Finding, ResponseTiming } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { kindBadge, responseRows } from '../src/data/derive.js';

const d = (over: Partial<ResponseTiming> = {}): ResponseTiming => ({
  reaction: 'within_grace',
  response_ms: 1840,
  grace_used: true,
  grace_ms: 3000,
  check_ms: 250,
  slow_response_ms: 1000,
  ...over,
});
const timing = (over: Partial<ResponseTiming> = {}) => ({ element: 'Open details', screen_name: 'Tasks', discovery: d(over) });
const attempt = (index: number, ms: number | null, outcome: 'reproduced' | 'not_reproduced', job = 'job_k') =>
  ({
    id: `rep_k${job}${index}`,
    job_id: job,
    started_at: '',
    ended_at: '',
    outcome,
    failed_at_step: null,
    vision_check: null,
    index,
    response: { response_ms: ms, grace_ms: 3000, check_ms: 250 },
  }) as Finding['repro_attempts'][number];

describe('kind badge', () => {
  it('shows "Slow response 1.8 s" and "No reaction", nothing for a bug', () => {
    expect(kindBadge({ kind: 'slow_response', timing: timing() })).toEqual({ label: 'Slow response 1.8 s', tone: 'warn' });
    expect(kindBadge({ kind: 'no_reaction', timing: timing({ reaction: 'none', response_ms: null }) })).toEqual({
      label: 'No reaction',
      tone: 'danger',
    });
    expect(kindBadge({})).toBeNull();
    expect(kindBadge({ kind: 'bug', timing: timing({ reaction: 'second_click' }) })).toBeNull();
  });
});

describe('response rows', () => {
  it('lists discovery and every finished replay with its measured time', () => {
    const rows = responseRows({
      timing: timing(),
      repro_attempts: [attempt(0, 1500, 'reproduced'), attempt(1, 400, 'not_reproduced'), attempt(2, null, 'reproduced')],
      repro_analysis: null,
    });
    expect(rows.map(({ id: _, ...r }) => r)).toEqual([
      { group: null, run: 'Discovery', measured: 'first change after 1840 ms', reproduced: null },
      { group: null, run: 'Replay 1', measured: 'first change after 1500 ms', reproduced: true },
      { group: null, run: 'Replay 2', measured: 'first change after 400 ms', reproduced: false },
      { group: null, run: 'Replay 3', measured: 'no change within 3.0 s', reproduced: true },
    ]);
    const none = { timing: timing({ reaction: 'none', response_ms: null }), repro_attempts: [], repro_analysis: null };
    expect(responseRows(none)[0]!.measured).toBe('no change within 3.0 s, also not after a second click');
    expect(responseRows({ timing: null, repro_attempts: [], repro_analysis: null })).toEqual([]);
  });

  it('groups the replays per repro round: layer and hypothesis, then the full path', () => {
    const hyp = (job_id: string, layer: 'direct' | 'recorded' | 'inferred', rank: number, summary: string) => ({
      job_id,
      layer,
      rank,
      summary,
    });
    const repro_analysis = {
      hypotheses: [hyp('job_a', 'direct', 1, 'The trigger alone'), hyp('job_b', 'inferred', 2, 'reload before the click')],
    } as unknown as Finding['repro_analysis'];
    const rows = responseRows({
      timing: timing(),
      repro_attempts: [
        attempt(0, null, 'reproduced', 'job_a'),
        attempt(1, 300, 'not_reproduced', 'job_a'),
        attempt(0, 200, 'not_reproduced', 'job_b'),
        attempt(0, 100, 'not_reproduced', 'job_c'),
      ],
      repro_analysis,
    });
    expect(rows.map((r) => [r.group, r.run])).toEqual([
      [null, 'Discovery'],
      ['Layer 1 · Direct', 'Replay 1'],
      ['Layer 1 · Direct', 'Replay 2'],
      ['Layer 3 · Hypothesis 2: reload before the click', 'Replay 1'],
      ['Full recorded path', 'Replay 1'],
    ]);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
  });

  it('shows the host load next to each measured time, and a late first-click reaction as such', () => {
    const late = attempt(0, 3250, 'not_reproduced');
    late.response = { ...late.response!, host_load: 0.42 };
    const second = attempt(1, null, 'reproduced');
    second.response = { ...second.response!, second_click_ms: 0, host_load: 1.5 };
    const rows = responseRows({
      timing: timing({ reaction: 'second_click', response_ms: null, host_load: 0.3 }),
      repro_attempts: [late, second],
    });
    expect(rows.map((r) => r.measured)).toEqual([
      'no change within 3.0 s; a second click worked · load 0.30',
      'first change after 3250 ms (after the grace period; no second click) · load 0.42',
      'no change within 3.0 s; second click: first change after 0 ms · load 1.50',
    ]);
  });
});
