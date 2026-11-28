import { SubStep } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import {
  fmtClock,
  fmtDuration,
  fmtSpan,
  fmtTokens,
  fmtUsd,
  relTime,
  showCredRefs,
  stepLabel,
  stepTiming,
  substepText,
  toolCall,
  visibleSubsteps,
} from '../src/data/format.js';

const NOW = Date.parse('2026-11-24T12:00:00.000Z');
const sub = (p: Partial<SubStep>): SubStep =>
  SubStep.parse({ index: 0, kind: 'action', status: 'finished', started_at: '2026-11-24T12:00:00.000Z', duration_ms: 1100, ...p });

describe('time formatters', () => {
  it('relTime', () => {
    expect(relTime('2026-11-24T11:59:30.000Z', NOW)).toBe('just now');
    expect(relTime('2026-11-24T11:58:00.000Z', NOW)).toBe('2 min ago');
    expect(relTime('2026-11-24T09:00:00.000Z', NOW)).toBe('3 h ago');
    expect(relTime('2026-11-23T08:00:00.000Z', NOW)).toBe('yesterday');
    expect(relTime('2026-11-20T08:00:00.000Z', NOW)).toBe('4 days ago');
    expect(relTime('2026-11-24T12:18:00.000Z', NOW)).toBe('in 18 min');
    expect(relTime('2026-11-24T12:00:20.000Z', NOW)).toBe('just now');
    expect(relTime(null, NOW)).toBe('—');
  });
  it('fmtSpan and fmtDuration', () => {
    expect(fmtSpan(40_000)).toBe('40 s');
    expect(fmtSpan(18 * 60_000)).toBe('18 min');
    expect(fmtSpan(125 * 60_000)).toBe('2 h 5 min');
    expect(fmtSpan(3 * 86_400_000)).toBe('3 days');
    expect(fmtDuration(900)).toBe('0.9 s');
    expect(fmtDuration(12_400)).toBe('12 s');
    expect(fmtDuration(72_000)).toBe('1 m 12 s');
    expect(fmtDuration(null)).toBe('—');
  });
  it('fmtClock uses local time (UTC in tests)', () => {
    expect(fmtClock('2026-11-24T12:41:07.000Z')).toBe('12:41:07');
  });
  it('numbers', () => {
    expect(fmtTokens(950)).toBe('950');
    expect(fmtTokens(1234)).toBe('1.2k');
    expect(fmtTokens(55_400)).toBe('55k');
    expect(fmtTokens(4_100_000)).toBe('4.1M');
    expect(fmtUsd(1.219)).toBe('$1.22');
    expect(fmtUsd(42.7)).toBe('$43');
  });
});

describe('sub-step lines', () => {
  it('formats plans, actions and errors like the live feed', () => {
    expect(substepText(sub({ kind: 'plan', yaml_flow: [{}, {}] }))).toBe('Plan → 2 actions (1.1 s)');
    expect(substepText(sub({ kind: 'plan', output: 'done' }))).toBe('Plan → done: done (1.1 s)');
    expect(substepText(sub({ action_type: 'Tap', locate_prompt: 'Assignee', center: [1012, 214] }))).toBe('Tap "Assignee" at (1012, 214)');
    expect(substepText(sub({ action_type: 'Input', locate_prompt: 'the search box', typed_text: 'report' }))).toBe(
      'Input "report" into the search box',
    );
    expect(substepText(sub({ action_type: 'KeyboardPress', key_name: 'Enter' }))).toBe('Press Enter');
    expect(substepText(sub({ action_type: 'Scroll', scroll: { direction: 'down', distance_px: 400 } }))).toBe('Scroll down 400px');
    expect(substepText(sub({ action_type: 'Tap', locate_prompt: 'Save', status: 'failed', error: 'not found' }))).toBe(
      'Tap "Save" failed: not found',
    );
    expect(substepText(sub({ kind: 'error', error: 'timeout' }))).toBe('Error: timeout');
    expect(substepText(sub({ kind: 'locate', locate_prompt: 'x', center: [1, 2] }))).toBe('Locate "x" at (1, 2)');
  });
  it('hides locate sub-steps in the list', () => {
    expect(visibleSubsteps({ substeps: [sub({ kind: 'plan' }), sub({ kind: 'locate' }), sub({})] }).map((s) => s.kind)).toEqual([
      'plan',
      'action',
    ]);
  });
});

describe('step labels', () => {
  it('labels and tool calls', () => {
    expect(stepLabel({ tool: 'look', instruction: null })).toBe('Describe screen');
    expect(stepLabel({ tool: 'act', instruction: 'open the first task' })).toBe('open the first task');
    expect(stepLabel({ tool: 'route_to', instruction: 'Tasks › List' })).toBe('Route to Tasks › List');
    expect(toolCall({ tool: 'act', instruction: 'choose "a"' })).toBe('act("choose \\"a\\"")');
    expect(toolCall({ tool: 'look', instruction: null })).toBe('look()');
  });
  it('marks a skipped describe call as cached', () => {
    const t = { brain_ms: 1, wait_before_ms: 0, act_ms: null, screenshot_ms: 1, identify_ms: null, total_ms: 900 };
    expect(stepTiming({ timings: { ...t, describe_ms: null } })).toBe('0.9 s (cached)');
    expect(stepTiming({ timings: { ...t, describe_ms: 400 } })).toBe('0.9 s');
  });
  it('never shows credential values, only names', () => {
    expect(showCredRefs('sign in with {{cred:demo-user.email}}')).toBe('sign in with ‹demo-user.email›');
    // Only names the agent would substitute (at most 64 characters) are shown as references.
    const long = `{{cred:${'a'.repeat(65)}}}`;
    expect(showCredRefs(long)).toBe(long);
  });
});
