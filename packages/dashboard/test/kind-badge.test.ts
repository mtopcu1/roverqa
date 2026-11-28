// Slow response / no reaction in the dashboard: the kind badge (the measured-time rows are tested in shared).
import type { ResponseTiming } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { kindBadge } from '../src/data/derive.js';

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
